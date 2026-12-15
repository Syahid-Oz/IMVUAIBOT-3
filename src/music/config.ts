/** Music-related configuration read from environment variables. */
export const musicConfig = {
	ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
	ffprobePath: process.env.FFPROBE_PATH || 'ffprobe',
	ytdlpPath: process.env.YTDLP_PATH || 'yt-dlp',
	ytdlpCookiesFile: process.env.YTDLP_COOKIES_FILE || process.env.COOKIES_FILE || '',
	jsRuntime: `node:${process.execPath}`,
	host: process.env.HOST || '127.0.0.1',
	port: Number(process.env.PORT || 3000),
	publicBaseUrl: process.env.PUBLIC_BASE_URL || '',
	musicEnabled: process.env.MUSIC_ENABLED !== 'false',
	musicMode: (process.env.MUSIC_MODE || 'radio') as 'radio' | 'local',
	musicStreamPort: Number(process.env.MUSIC_STREAM_PORT || 3001),
	musicStreamToken: process.env.MUSIC_STREAM_TOKEN || '',
	musicPublicStreamUrl: process.env.MUSIC_PUBLIC_STREAM_URL || '',
	musicDefaultVolume: Number(process.env.MUSIC_DEFAULT_VOLUME || 80),
	musicMaxQueue: Number(process.env.MUSIC_MAX_QUEUE || 50),
	botName: process.env.BOT_NAME || 'Bot',
};