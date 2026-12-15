import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { musicConfig as config } from './config';

export interface ResolvedTrack {
	input: string;
	streamUrl: string | null;
	title: string;
	artist: string | null;
	durationMs: number | null;
	thumbnail: string | null;
	isLive: boolean;
	source: 'youtube' | 'url' | 'file' | 'search' | 'stream';
}

export function isUrl(value: string): boolean {
	return isHttpUrl(value);
}

export function isHttpUrl(value: string): boolean {
	return /^https?:\/\//i.test(value);
}

export class YouTubeBlockedError extends Error {
	constructor() {
		super('YouTube blocked this server. Add a cookies file or use a direct MP3 URL.');
		this.name = 'YouTubeBlockedError';
	}
}

const AUDIO_EXTENSIONS = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|webm)(\?.*)?$/i;
const RADIO_HINT = /\.(m3u8?|pls)(\?.*)?$|radio|stream|listen|live/i;

// Resolve yt-dlp binary (env, PATH, or python module).
let ytdlpResolved: string | null = null;
function resolveYtDlp(): string {
	if (ytdlpResolved) return ytdlpResolved;
	const fromEnv = process.env.YTDLP_PATH;
	if (fromEnv && fs.existsSync(fromEnv)) {
		ytdlpResolved = fromEnv;
		return ytdlpResolved;
	}
	// try PATH
	try {
		const { execFileSync } = require('node:child_process');
		execFileSync(config.ytdlpPath, ['--version'], { stdio: 'ignore' });
		ytdlpResolved = config.ytdlpPath;
		return ytdlpResolved;
	} catch {
		// fallback python module
		try {
			const { execFileSync } = require('node:child_process');
			execFileSync('python', ['-m', 'yt_dlp', '--version'], { stdio: 'ignore' });
			ytdlpResolved = 'python';
			return ytdlpResolved; // handled specially in spawn args
		} catch {
			throw new Error('yt-dlp not found. Set YTDLP_PATH or install yt-dlp.');
		}
	}
}

export async function ensureYtDlp(): Promise<string> {
	return resolveYtDlp();
}

export function ytdlpExtraArgs(): string[] {
	const args = ['--js-runtimes', config.jsRuntime];
	if (process.env.COOKIES_FROM_BROWSER) args.push('--cookies-from-browser', process.env.COOKIES_FROM_BROWSER);
	else if (config.ytdlpCookiesFile) args.push('--cookies', config.ytdlpCookiesFile);
	return args;
}

function spawnYtDlp(args: string[]): { cmd: string; fullArgs: string[] } {
	const bin = resolveYtDlp();
	if (bin === 'python') return { cmd: 'python', fullArgs: ['-m', 'yt_dlp', ...args] };
	return { cmd: bin, fullArgs: args };
}

function run(cmd: string, args: string[], timeoutMs = 45_000): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		let stdout = '';
		let stderr = '';
		let settled = false;
		const timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				child.kill('SIGKILL');
				reject(new Error('timed out'));
			}
		}, timeoutMs);
		child.stdout.on('data', (c: Buffer) => {
			stdout += c.toString();
			if (stdout.length > 8 * 1024 * 1024) child.kill('SIGKILL');
		});
		child.stderr.on('data', (c: Buffer) => {
			stderr += c.toString();
			if (stderr.length > 64 * 1024) stderr = stderr.slice(-32 * 1024);
		});
		child.on('error', (e: NodeJS.ErrnoException) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (e.code === 'ENOENT') reject(new Error(`${cmd} not found.`));
			else reject(e);
		});
		child.on('close', (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (code === 0) resolve({ stdout, stderr });
			else reject(new Error(`${path.basename(cmd)} exited ${code}: ${stderr.trim().split('\n').slice(-3).join(' ')}`));
		});
	});
}

async function probeDuration(file: string): Promise<number | null> {
	try {
		const { stdout } = await run(config.ffprobePath, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], 10_000);
		const seconds = Number(stdout.trim());
		return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null;
	} catch {
		return null;
	}
}

interface YtDlpInfo {
	title?: string;
	track?: string;
	artist?: string;
	uploader?: string;
	channel?: string;
	duration?: number;
	thumbnail?: string;
	webpage_url?: string;
	url?: string;
	is_live?: boolean;
	entries?: YtDlpInfo[];
}

export async function resolveWithYtDlp(target: string, source: 'url' | 'search'): Promise<ResolvedTrack> {
	const ytdlp = await ensureYtDlp();
	const { cmd, fullArgs } = spawnYtDlp([...ytdlpExtraArgs(), '-J', '--no-playlist', '--no-warnings', '--socket-timeout', '15', target]);
	let stdout: string;
	try {
		const res = await run(cmd, fullArgs);
		stdout = res.stdout;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (/sign in to confirm|not a bot/i.test(message)) throw new YouTubeBlockedError();
		throw error;
	}
	const parsed = JSON.parse(stdout) as YtDlpInfo;
	const info = parsed.entries?.[0] ?? parsed;
	if (!info || !info.title) throw new Error('No result was found for that input.');
	const durationMs = typeof info.duration === 'number' ? Math.round(info.duration * 1000) : null;
	const webUrl = info.webpage_url || (source === 'url' ? target : null);
	return {
		input: webUrl || target,
		streamUrl: webUrl,
		title: info.track || info.title,
		artist: info.artist || info.uploader || info.channel || null,
		durationMs,
		thumbnail: info.thumbnail || null,
		isLive: Boolean(info.is_live),
		source: source === 'url' ? 'youtube' : 'search',
	};
}

export async function resolveTrack(rawInput: string): Promise<ResolvedTrack> {
	const input = rawInput.trim();
	if (!input) throw new Error('No track or URL was given.');

	const localPath = path.resolve(input);
	if (fs.existsSync(localPath) && fs.statSync(localPath).isFile()) {
		const title = path.basename(localPath).replace(/\.[^.]+$/, '');
		return {
			input: localPath,
			streamUrl: null,
			title,
			artist: null,
			durationMs: await probeDuration(localPath),
			thumbnail: null,
			isLive: false,
			source: 'file',
		};
	}

	if (isHttpUrl(input)) {
		if (AUDIO_EXTENSIONS.test(input) || RADIO_HINT.test(input)) {
			const isPlaylist = /\.(m3u8?|pls)(\?.*)?$/i.test(input);
			return {
				input,
				streamUrl: input,
				title: decodeURIComponent(input.split('/').pop()?.split('?')[0] || 'Audio stream'),
				artist: null,
				durationMs: null,
				thumbnail: null,
				isLive: isPlaylist || /radio|stream|listen|live/i.test(input) || !AUDIO_EXTENSIONS.test(input),
				source: isPlaylist ? 'stream' : 'url',
			};
		}
		return resolveWithYtDlp(input, 'url');
	}

	try {
		return await resolveWithYtDlp(`ytsearch1:${input}`, 'search');
	} catch (error) {
		if (!(error instanceof YouTubeBlockedError)) throw error;
		return resolveWithYtDlp(`scsearch1:${input}`, 'search');
	}
}