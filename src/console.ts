/** Console commands (/bulk, /say, /status, etc.) and reply helpers. */
import * as readline from 'readline';
import { getConfig } from './config';
import { RoomConnection } from './imvu/room';
import { sendRoomMessage } from './imvu/chat';
import { chatReply } from './ai/ai';

/** Split a reply into separate short sentences for human-like typing. */
export function splitReply(text: string): string[] {
	return text
		.split(/(?<=[.!?\u2026]["')\]]?)\s+|\n+/)
		.map((part) => part.trim())
		.filter(Boolean);
}

/** Pause that looks like a human typing the next line. */
export function humanDelay(text: string): Promise<void> {
	const typing = text.length * 70;
	const pause = Math.floor(Math.random() * 1200);
	const total = Math.min(5000, Math.max(700, typing + pause));
	return new Promise((resolve) => setTimeout(resolve, total));
}

interface ConsoleDeps {
	getRoom(): RoomConnection | null;
	statusPanel(): void;
	shutdown(code: number, explicitLogout?: boolean): Promise<void>;
}

export function startCommandLine(deps: ConsoleDeps): void {
	const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
	let bulkLines: string[] | null = null;
	let bulkSending = false;

	const sendBulk = async (lines: string[]): Promise<void> => {
		const config = getConfig();
		bulkSending = true;
		try {
			for (let i = 0; i < lines.length; i++) {
				const text = lines[i].trim();
				if (!text) continue;
				const room = deps.getRoom();
				if (!room?.mount) {
					console.log('[WARN] No room connection - bulk send stopped');
					return;
				}
				if (i > 0) await humanDelay(text);
				try {
					await sendRoomMessage(room.mount, text, config.maxReplyLength);
					console.log(`[\u2713] Bulk ${i + 1}/${lines.length}: ${text}`);
				} catch (error) {
					console.error(`[ERROR] Could not send IMVU message: ${String(error).slice(0, 120)}`);
					return;
				}
			}
			console.log(`[\u2713] Bulk send done (${lines.length} lines)`);
		} finally {
			bulkSending = false;
		}
	};

	rl.on('line', async (line) => {
		const input = line.trim();

		if (bulkSending) {
			console.log('[bulk] Still sending - command ignored. Wait until it finishes.');
			return;
		}

		if (bulkLines !== null) {
			if (input === '/cancel') {
				bulkLines = null;
				console.log('[bulk] Cancelled. Nothing was sent.');
				return;
			}
			if (input === '.') {
				const lines = bulkLines;
				bulkLines = null;
				if (lines.length === 0) {
					console.log('No lines to send.');
					return;
				}
				await sendBulk(lines);
				return;
			}
			if (input) {
				bulkLines.push(input);
				console.log(`[bulk ${bulkLines.length}] ${input}`);
			}
			return;
		}

		if (!input) return;
		const command = input.toLowerCase();

		if (command === '/bulk' || command.startsWith('/bulk ')) {
			const rest = input.slice('/bulk'.length).trim();
			if (!rest) {
				bulkLines = [];
				console.log('Bulk mode: type one message per line. Type "." on its own line to send, or /cancel to abort.');
				return;
			}
			const lines = rest.split('|').map((s) => s.trim()).filter(Boolean);
			await sendBulk(lines);
			return;
		}

		if (command.startsWith('/say ')) {
			const text = input.slice('/say '.length).trim();
			const room = deps.getRoom();
			if (!room?.mount) {
				console.log('[WARN] No room connection - cannot send');
				return;
			}
			if (!text) {
				console.log('Usage: /say <text>');
				return;
			}
			try {
				await sendRoomMessage(room.mount, text, getConfig().maxReplyLength);
				console.log(`[✓] Sent to room: ${text}`);
			} catch (error) {
				console.error(`[ERROR] Could not send IMVU message: ${String(error).slice(0, 120)}`);
			}
			return;
		}

		if (command === '/test') {
			console.log('Testing AI reply pipeline...');
			try {
				const reply = await chatReply('console-test', `hello ${getConfig().botName}, are you there?`);
				console.log(reply === null ? '[WARN] Rate limited - no reply generated' : `[✓] AI reply: ${reply}`);
			} catch (error) {
				console.error(`[ERROR] AI test failed: ${String(error).slice(0, 120)}`);
			}
			return;
		}

		switch (command) {
			case '/status':
				deps.statusPanel();
				break;
			case '/help':
				console.log('Commands: /status, /say <text>, /bulk <line1 | line2 | ...>, /bulk (multi-line, end with . or /cancel), /test, /logout, /exit');
				break;
			case '/logout':
				await deps.shutdown(0, true);
				break;
			case '/exit':
				await deps.shutdown(0);
				break;
			default:
				console.log('Unknown command. Try /help');
		}
	});
}
