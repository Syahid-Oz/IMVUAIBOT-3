import { ImvuAccount } from '../imvu/auth';
import { getRoomRadio, RoomRadioController } from '../imvu/radio';
import { MusicPlayer } from './player';
import { musicConfig as config } from './config';

export class MusicService {
	readonly player = new MusicPlayer();
	private radio: RoomRadioController | null = null;
	private lastRadioAttempt = 0;
	private readonly radioRetryMs = 30_000;
	radioPush: { lastPushedUrl: string | null; lastPushedAt: string | null; lastError: string | null } = {
		lastPushedUrl: null,
		lastPushedAt: null,
		lastError: null,
	};

	constructor(
		private readonly account: ImvuAccount,
		private readonly roomId: string
	) {}

	async init(): Promise<void> {
		await this.player.init();
		this.player.onTrackChange = () => void this.syncRadio();
	}

	private async ensureRadio(): Promise<RoomRadioController | null> {
		if (this.radio) return this.radio;
		const now = Date.now();
		if (now - this.lastRadioAttempt < this.radioRetryMs) return null;
		this.lastRadioAttempt = now;
		this.radio = await getRoomRadio(this.account, this.roomId);
		if (!this.radio) console.log('[MUSIC] Room radio not available (bot may need moderator rights).');
		return this.radio;
	}

	async syncRadio(): Promise<void> {
		if (!config.musicEnabled || config.musicMode !== 'radio') return;
		const radio = await this.ensureRadio();
		if (!radio) return;
		const url = this.player.stream.publicUrl();
		if (!url.startsWith('https://')) {
			this.radioPush.lastError = 'IMVU radio needs a public HTTPS stream URL. Set MUSIC_PUBLIC_STREAM_URL.';
			return;
		}
		try {
			const state = await radio.refresh();
			if (state.playing && state.stationUrl === url) {
				this.radioPush.lastPushedUrl = url;
				this.radioPush.lastError = null;
				return;
			}
			await radio.setStation(url, `${config.botName} Radio`);
			await radio.start();
			this.radioPush = { lastPushedUrl: url, lastPushedAt: new Date().toISOString(), lastError: null };
			console.log('[MUSIC] IMVU room radio set to bot stream:', url);
		} catch (error) {
			this.radioPush.lastError = error instanceof Error ? error.message : String(error);
			console.error('[MUSIC] Could not update IMVU room radio:', this.radioPush.lastError);
		}
	}

	async play(query: string): Promise<string> {
		try {
			const track = await this.player.play(query);
			if (!track) return 'Queue empty.';
			void this.syncRadio();
			const np = this.player.nowPlaying();
			return `Now playing: ${np.title}${np.artist ? ' - ' + np.artist : ''}`;
		} catch (error) {
			return `Could not play: ${error instanceof Error ? error.message : String(error)}`;
		}
	}

	async skip(): Promise<string> {
		await this.player.skip();
		const np = this.player.nowPlaying();
		if (np.title) {
			void this.syncRadio();
			return `Now playing: ${np.title}${np.artist ? ' - ' + np.artist : ''}`;
		}
		return 'Skipped. Queue empty.';
	}

	async stop(): Promise<string> {
		await this.player.stop();
		const radio = await this.ensureRadio();
		if (radio) {
			try { await radio.stop(); } catch { /* ignore */ }
		}
		return 'Stopped.';
	}

	nowPlaying(): string {
		const np = this.player.nowPlaying();
		if (!np.title) return 'Nothing is playing.';
		let text = `Now playing: ${np.title}`;
		if (np.artist) text += ` - ${np.artist}`;
		if (np.queueLength) text += ` | ${np.queueLength} queued`;
		return text;
	}

	queueList(): string {
		const items = this.player.queueList();
		if (items.length === 0 && !this.player.nowPlaying().title) return 'Queue is empty.';
		const lines: string[] = [];
		const np = this.player.nowPlaying();
		if (np.title) lines.push(`Now: ${np.title}`);
		items.forEach((t, i) => lines.push(`${i + 1}. ${t}`));
		return lines.join(' | ');
	}

	async status(): Promise<string> {
		const radio = await this.ensureRadio();
		if (!radio) return 'Radio unavailable.';
		try {
			const state = await radio.refresh();
			const stream = this.player.stream.status();
			return `Radio: ${state.status} | stream listeners: ${stream.listeners} | publicUrl: ${stream.publicUrl}`;
		} catch {
			return 'Radio status unavailable.';
		}
	}

	async shutdown(): Promise<void> {
		await this.player.shutdown();
	}
}