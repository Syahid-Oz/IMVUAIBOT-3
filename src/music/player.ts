import { spawn, type ChildProcess } from 'node:child_process';
import { musicConfig as config } from './config';
import { resolveTrack, type ResolvedTrack } from './ytdlp';
import { Mp3StreamServer } from './stream';

export type PlayerState = 'idle' | 'loading' | 'playing' | 'paused' | 'error';

export interface NowPlaying {
	state: PlayerState;
	title: string | null;
	artist: string | null;
	durationMs: number | null;
	thumbnail: string | null;
	positionMs: number;
	queueLength: number;
	lastError: string | null;
}

const FFMPEG_MP3_ARGS = [
	'-hide_banner',
	'-loglevel',
	'error',
	'-f',
	'mp3',
	'-b:a',
	'128k',
	'-ar',
	'44100',
	'-ac',
	'2',
	'-flush_packets',
	'1',
	'-id3v2_version',
	'0',
];

export class MusicPlayer {
	readonly stream = new Mp3StreamServer();
	state: PlayerState = 'idle';
	current: ResolvedTrack | null = null;
	queue: ResolvedTrack[] = [];
	volume = config.musicDefaultVolume;
	lastError: string | null = null;
	startedAt: string | null = null;
	onTrackChange?: () => void;

	private children: ChildProcess[] = [];
	private transcoder: ChildProcess | null = null;
	private progressUs = 0;
	private baseOffsetMs = 0;
	private wallStartedAt = 0;
	private pausedOffsetMs = 0;
	private advancing = false;
	private stopRequested = false;
	private runId = 0;
	private youtubeBlocked = false;

	async init(): Promise<void> {
		try {
			await this.stream.start();
		} catch (error) {
			this.lastError = error instanceof Error ? error.message : String(error);
			console.error('[MUSIC] Stream server failed to start:', this.lastError);
		}
	}

	async enqueue(input: string, requestedBy?: string): Promise<ResolvedTrack> {
		const track = await resolveTrack(input);
		this.queue.push(track);
		this.trimQueue();
		return track;
	}

	private trimQueue(): void {
		while (this.queue.length > config.musicMaxQueue) this.queue.shift();
	}

	async play(input?: string): Promise<ResolvedTrack | null> {
		if (input) {
			const track = await this.enqueue(input);
			if (this.state === 'playing' || this.state === 'loading') return track;
		}
		if (this.state === 'paused' && this.current) {
			await this.resume();
			return this.current;
		}
		if (this.state === 'playing') return this.current;
		return this.playNext();
	}

	private async playNext(): Promise<ResolvedTrack | null> {
		if (this.advancing) return this.current;
		this.advancing = true;
		try {
			const next = this.queue.shift() ?? null;
			if (!next) {
				this.stopProcesses();
				this.current = null;
				this.state = 'idle';
				this.pausedOffsetMs = 0;
				return null;
			}
			this.current = next;
			await this.startItem(next, 0);
			return next;
		} finally {
			this.advancing = false;
		}
	}

	private async startItem(item: ResolvedTrack, offsetMs: number): Promise<void> {
		this.stopProcesses();
		const runId = ++this.runId;
		this.stopRequested = false;
		this.progressUs = 0;
		this.baseOffsetMs = offsetMs;
		this.youtubeBlocked = false;
		this.pausedOffsetMs = offsetMs;
		this.wallStartedAt = Date.now();
		this.state = 'loading';
		this.lastError = null;

		if (!config.musicEnabled) {
			this.state = 'idle';
			this.lastError = 'Music is disabled.';
			return;
		}
		if (!this.stream.listening) {
			try {
				await this.stream.start();
			} catch (error) {
				this.lastError = error instanceof Error ? error.message : String(error);
				this.state = 'error';
				return;
			}
		}

		const volumeFilter = `volume=${(this.volume / 100).toFixed(2)}`;
		const startSeconds = offsetMs / 1000;
		const isYoutube = item.source === 'youtube' || item.source === 'search';
		let source: ChildProcess | null = null;

		try {
			if (isYoutube) {
				const ytdlpMod = await import('./ytdlp');
				const ytdlp = await ytdlpMod.ensureYtDlp();
				const extra = ytdlpMod.ytdlpExtraArgs();
				source = spawn(
					ytdlp === 'python' ? 'python' : ytdlp,
					ytdlp === 'python'
						? ['-m', 'yt_dlp', ...extra, '-f', 'bestaudio/best', '--no-playlist', '--no-warnings', '--quiet', '--no-progress', '-o', '-', item.input]
						: [...extra, '-f', 'bestaudio/best', '--no-playlist', '--no-warnings', '--quiet', '--no-progress', '-o', '-', item.input],
					{ stdio: ['ignore', 'pipe', 'pipe'] },
				);
				this.children.push(source);
				source.stderr?.on('data', (c: Buffer) => {
					const t = c.toString().trim();
					if (t) console.log('[MUSIC] yt-dlp:', t.slice(0, 200));
					if (/403|forbidden/i.test(t)) this.youtubeBlocked = true;
				});
				source.on('error', (e: Error) => {
					if (runId !== this.runId) return;
					console.error('[MUSIC] source error:', e.message);
					this.failItem(e.message);
				});

			}

			const args = [
				'-hide_banner',
				'-loglevel',
				'error',
				...(item.isLive ? [] : ['-re']),
				...(startSeconds > 1 ? ['-ss', startSeconds.toFixed(3)] : []),
				...(isYoutube ? ['-i', 'pipe:0'] : ['-i', item.input]),
				'-vn',
				'-filter:a',
				volumeFilter,
				...FFMPEG_MP3_ARGS,
				'-progress',
				'pipe:2',
				'pipe:1',
			];
			const ffmpeg = spawn(config.ffmpegPath, args, { stdio: [isYoutube ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
			this.children.push(ffmpeg);
			this.transcoder = ffmpeg;
			this.pipelineDescription = isYoutube ? 'yt-dlp | ffmpeg → MP3' : 'ffmpeg → MP3';

			if (isYoutube && source?.stdout && ffmpeg.stdin) {
				source.stdout.pipe(ffmpeg.stdin);
			}

			ffmpeg.stdout?.on('data', (chunk: Buffer) => {
				this.stream.write(chunk);
			});
			ffmpeg.stderr?.on('data', (chunk: Buffer) => {
				const text = chunk.toString();
				for (const line of text.split('\n')) {
					const m = /^out_time_us=(\d+)/.exec(line.trim());
					if (m) this.progressUs = Number(m[1]);
				}
				if (/403|forbidden/i.test(text)) this.youtubeBlocked = true;
				if (/error|failed|invalid/i.test(text)) console.warn('[MUSIC] ffmpeg:', text.slice(0, 300));
			});
			ffmpeg.on('error', (e: NodeJS.ErrnoException) => {
				if (runId !== this.runId) return;
				const msg = e.code === 'ENOENT' ? 'FFmpeg not found. Set FFMPEG_PATH.' : `FFmpeg failed: ${e.message}`;
				this.failItem(msg);
			});
			ffmpeg.on('close', (code) => {
				if (this.stopRequested || runId !== this.runId) return;
				if (code === 0) {
					this.onTrackEnded();
				} else if (this.youtubeBlocked) {
					void this.failItem('Forbidden (YouTube blocked)');
				} else {
					void this.failItem(`Playback stopped with exit code ${code}.`);
				}
			});

			this.state = 'playing';
			this.startedAt = new Date().toISOString();
			console.log('[MUSIC] Playback started:', item.title);
			this.onTrackChange?.();
		} catch (error) {
			this.failItem(error instanceof Error ? error.message : String(error));
		}
	}

	private onTrackEnded(): void {
		this.onTrackChange?.();
		this.stopProcesses();
		if (this.queue.length === 0) {
			this.current = null;
			this.state = 'idle';
			return;
		}
		void this.playNext();
	}

	private async failItem(message: string): Promise<void> {
		if (this.stopRequested) return;
		this.lastError = message;
		this.state = 'error';
		console.error('[MUSIC] Playback error:', message);
		const failed = this.current;
		this.stopProcesses();
		// Fall back to SoundCloud when YouTube blocks the server's IP.
		if (failed && (failed.source === 'youtube' || failed.source === 'search') && /403|forbidden/i.test(message)) {
			try {
				const ytdlpMod = await import('./ytdlp');
				const scTrack = await ytdlpMod.resolveWithYtDlp(`scsearch1:${failed.title}`, 'search');
				this.queue.unshift(scTrack);
				this.current = null;
				setTimeout(() => {
					void this.playNext();
				}, 500);
				return;
			} catch {
				// fall through
			}
		}
		setTimeout(() => {
			void this.playNext();
		}, 2000);
	}

	async skip(): Promise<void> {
		this.stopProcesses();
		this.stopRequested = true;
		this.current = null;
		await this.playNext();
	}

	async stop(): Promise<void> {
		this.stopRequested = true;
		this.stopProcesses();
		this.current = null;
		this.queue = [];
		this.state = 'idle';
		this.pausedOffsetMs = 0;
		this.progressUs = 0;
	}

	async pause(): Promise<void> {
		if (this.state !== 'playing' && this.state !== 'loading') return;
		this.pausedOffsetMs = this.positionMs();
		this.stopProcesses();
		this.state = 'paused';
	}

	async resume(): Promise<void> {
		if (this.state !== 'paused') {
			if (this.state === 'idle') await this.playNext();
			return;
		}
		if (!this.current) {
			await this.playNext();
			return;
		}
		await this.startItem(this.current, this.pausedOffsetMs);
	}

	async setVolume(volume: number): Promise<number> {
		const next = Math.min(200, Math.max(0, Math.round(volume)));
		const offset = this.positionMs();
		this.volume = next;
		if ((this.state === 'playing' || this.state === 'loading') && this.current) {
			this.stopProcesses();
			await this.startItem(this.current, offset);
		}
		return this.volume;
	}

	private positionMs(): number {
		if (this.state === 'paused') return this.pausedOffsetMs;
		if (this.state !== 'playing' && this.state !== 'loading') return this.pausedOffsetMs;
		if (this.progressUs > 0) return this.baseOffsetMs + Math.round(this.progressUs / 1000);
		return this.baseOffsetMs + Math.max(0, Date.now() - this.wallStartedAt);
	}

	nowPlaying(): NowPlaying {
		return {
			state: this.state,
			title: this.current?.title ?? null,
			artist: this.current?.artist ?? null,
			durationMs: this.current?.durationMs ?? null,
			thumbnail: this.current?.thumbnail ?? null,
			positionMs: this.positionMs(),
			queueLength: this.queue.length,
			lastError: this.lastError,
		};
	}

	queueList(): string[] {
		return this.queue.map((t) => t.title);
	}

	private stopProcesses(): void {
		this.runId += 1;
		for (const child of this.children) {
			try {
				if (!child.killed) child.kill('SIGKILL');
			} catch {
				/* already gone */
			}
		}
		this.children = [];
		this.transcoder = null;
		this.progressUs = 0;
	}

	async shutdown(): Promise<void> {
		this.stopProcesses();
		await this.stream.stop();
	}
}