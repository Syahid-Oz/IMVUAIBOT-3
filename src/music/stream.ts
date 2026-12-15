import http from 'node:http';
import { musicConfig as config } from './config';

const MAX_BUFFERED_BYTES = 1024 * 1024;

interface Listener {
	res: http.ServerResponse;
	startedAt: number;
	bytes: number;
	cleaned: boolean;
}

export class Mp3StreamServer {
	private server: http.Server | null = null;
	private readonly listeners = new Set<Listener>();
	private prebuffer: Buffer[] = [];
	private prebufferBytes = 0;
	private startedAt: string | null = null;
	private bytesWritten = 0;
	private lastChunkAt: string | null = null;
	private shared = false;
	private readonly maxPrebuffer = 64 * 1024;

	readonly token = config.musicStreamToken;

	streamPath(): string {
		return this.token ? `/stream/${this.token}.mp3` : '/stream/audio.mp3';
	}

	localUrl(): string {
		const port = config.musicStreamPort;
		const host = config.publicBaseUrl || `http://127.0.0.1:${port}`;
		return `${host}${this.streamPath()}`;
	}

	publicUrl(): string {
		const base = config.musicPublicStreamUrl || '';
		if (base) {
			if (base.endsWith('.mp3')) return base;
			return `${base}${this.streamPath()}`;
		}
		return this.localUrl();
	}

	async start(): Promise<void> {
		if (this.server || this.shared) return;
		this.server = http.createServer((req, res) => this.handle(req, res));
		await new Promise<void>((resolve, reject) => {
			this.server?.once('error', reject);
			this.server?.listen(config.musicStreamPort, config.host, () => resolve());
		});
		this.startedAt = new Date().toISOString();
		console.log(`[STREAM] listening on ${config.musicStreamPort} path ${this.streamPath()} url ${this.publicUrl()}`);
	}

	handle(req: http.IncomingMessage, res: http.ServerResponse): void {
		const url = new URL(req.url || '/', 'http://localhost');
		if (url.pathname === '/health') {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ ok: true, listeners: this.listeners.size, bytesWritten: this.bytesWritten, startedAt: this.startedAt }));
			return;
		}
		if (url.pathname !== this.streamPath()) {
			res.writeHead(404, { 'Content-Type': 'text/plain' });
			res.end('Not found');
			return;
		}
		res.writeHead(200, {
			'Content-Type': 'audio/mpeg',
			'Cache-Control': 'no-cache, no-store, must-revalidate',
			Pragma: 'no-cache',
			Connection: 'close',
			'Access-Control-Allow-Origin': '*',
			'icy-name': `${config.botName} Radio`,
			'icy-genre': 'Various',
			'icy-br': '128',
		});
		try {
			for (const chunk of this.prebuffer) res.write(chunk);
		} catch {
			res.destroy();
			return;
		}
		const listener: Listener = { res, startedAt: Date.now(), bytes: 0, cleaned: false };
		this.listeners.add(listener);
		const cleanup = () => {
			if (listener.cleaned) return;
			listener.cleaned = true;
			this.listeners.delete(listener);
		};
		res.on('close', cleanup);
		req.on('aborted', cleanup);
		if (req.aborted) cleanup();
	}

	write(chunk: Buffer): void {
		if (chunk.length === 0) return;
		this.bytesWritten += chunk.length;
		this.lastChunkAt = new Date().toISOString();
		this.prebuffer.push(chunk);
		this.prebufferBytes += chunk.length;
		while (this.prebufferBytes > this.maxPrebuffer && this.prebuffer.length > 1) {
			const removed = this.prebuffer.shift();
			if (removed) this.prebufferBytes -= removed.length;
		}
		for (const listener of [...this.listeners]) {
			if (listener.cleaned || listener.res.destroyed || listener.res.writableEnded) {
				if (!listener.cleaned) {
					listener.cleaned = true;
					this.listeners.delete(listener);
				}
				continue;
			}
			if (listener.res.writableLength > MAX_BUFFERED_BYTES) {
				listener.cleaned = true;
				this.listeners.delete(listener);
				try { listener.res.destroy(); } catch { /* ignore */ }
				continue;
			}
			listener.bytes += chunk.length;
			const ok = listener.res.write(chunk);
			if (!ok) {
				listener.res.once('drain', () => { /* backpressure */ });
			}
		}
	}

	get listenerCount(): number {
		return this.listeners.size;
	}

	get listening(): boolean {
		return this.server !== null;
	}

	status(): Record<string, unknown> {
		return {
			listening: this.listening,
			listeners: this.listenerCount,
			port: config.musicStreamPort,
			path: this.streamPath(),
			localUrl: this.localUrl(),
			publicUrl: this.publicUrl(),
			publicUrlConfigured: Boolean(config.musicPublicStreamUrl),
			bytesWritten: this.bytesWritten,
			startedAt: this.startedAt,
			lastAudioChunkAt: this.lastChunkAt,
		};
	}

	async stop(): Promise<void> {
		for (const listener of this.listeners) {
			if (!listener.cleaned) {
				listener.cleaned = true;
				try { listener.res.end(); } catch { /* ignore */ }
			}
		}
		this.listeners.clear();
		if (this.server) {
			await new Promise<void>((resolve) => this.server?.close(() => resolve()));
			this.server = null;
		}
	}
}