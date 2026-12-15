/**
 * IMVU AI Bot - entry point.
 *
 * Flow:
 *   authenticate IMVU account -> connect IMQ realtime -> enter configured
 *   room -> enable existing AI chatbot -> relay room messages to the AI and
 *   back.
 *
 * Features:
 *   - Auto-reply room chat (mention-based)
 *   - Auto-reply to inbox/private messages
 *   - Auto-accept friend requests
 *   - 24/7 keep-alive with automatic reconnection
 *
 * Run with: npm start
 */
import 'reflect-metadata';

import { getConfig, hasAi, ConfigError, BotConfig } from './config';
import { login, logout, ImvuAccount, AuthError } from './imvu/auth';
import { RoomConnection } from './imvu/room';
import { onRoomMessage, onUserJoined, sendRoomMessage, observeRoomEvent, setRoomChatContext } from './imvu/chat';
import { chatReply, registerSelfIds } from './ai/ai';
import { startCommandLine, splitReply, humanDelay } from './console';
import { FriendRequestManager, createFriendRequestManager } from './imvu/friendRequests';
import { MusicService } from './music/service';
import { registerBotSelfId, onPrivateMessage, handlePrivateMessage } from './imvu/messages';
import { IMQMessageMount } from '../packages/imq/src/message/IMQMessageMount';
import {
	buildWelcome,
	WELCOME_SETTLE_MS,
	WELCOME_MIN_INTERVAL_MS,
	WELCOME_MAX_PER_MINUTE,
} from './welcome';
import {
	initPresence,
	announcePresence,
	getLastOutfitAnnounceAt,
	sit,
	stand,
	randomPosition,
} from './presence';

let account: ImvuAccount | null = null;
let room: RoomConnection | null = null;
let chatbotEnabled = false;
let booted = false;
let friendManager: FriendRequestManager | null = null;
let musicService: MusicService | null = null;
let inboxMount: IMQMessageMount | null = null;
let presenceTimer: ReturnType<typeof setInterval> | null = null;

/** Set up inbox/private message auto-reply. */
async function setupInboxHandling(
	account: ImvuAccount,
	config: BotConfig,
	room: RoomConnection
): Promise<void> {
	// Register the bot's own ID to filter out self-messages
	registerBotSelfId(account.legacyCid);

	// Discover the user's messages queue via the IMVU API
	// The user resource typically advertises the messages queue
	let messagesQueue = '';
	let messagesMount = 'messages';

	try {
		const user = await account.client.request(`/user/user-${account.id}`);
		const userData = user.denormalized[user.id]?.data as Record<string, any> | undefined;

		messagesQueue = String(userData?.imq_queue ?? userData?.messages_queue ?? '');
		messagesMount = String(userData?.imq_messages_mount ?? userData?.messages_mount ?? 'messages');

		if (!messagesQueue) {
			// Fallback to a standard pattern if not advertised
			messagesQueue = `/user/user-${account.id}/messages`;
		}
	} catch (error) {
		console.error(`[WARN] Could not discover messages queue: ${String(error).slice(0, 120)}`);
		// Use fallback pattern
		messagesQueue = `/user/user-${account.id}/messages`;
	}

	console.log(`[INFO] Subscribing to inbox queue: ${messagesQueue}`);

	// Subscribe to the messages queue using the room's IMQ manager
	const mount = await new Promise<IMQMessageMount>((resolve, reject) => {
		room.manager.subscribeMessage(
			messagesQueue,
			messagesMount,
			(error: unknown, result: IMQMessageMount) => {
				if (error) {
					reject(new Error(`Could not subscribe to inbox: ${error}`));
				} else {
					resolve(result);
				}
			}
		);
	});

	inboxMount = mount;

	// Wire up the private message handler
	onPrivateMessage(mount, async (message) => {
		if (!chatbotEnabled) {
			return;
		}

		console.log(`[INBOX] Message from ${message.userId}: ${message.text.slice(0, 60)}${message.text.length > 60 ? '...' : ''}`);

		try {
			await handlePrivateMessage(mount, message);
		} catch (error) {
			console.error(`[ERROR] Failed to handle inbox message: ${String(error).slice(0, 120)}`);
		}
	});

	console.log('[✓] Inbox message listener attached');
}

function statusPanel(): void {
	if (!account) {
		console.log(
			[
				'\u2554' + '\u2550'.repeat(30) + '\u2557',
				'\u2551' + '       IMVU AI BOT'.padEnd(30) + '\u2551',
				'\u2560' + '\u2550'.repeat(30) + '\u2563',
				'\u2551 Status: Disconnected'.padEnd(31) + '\u2551',
				'\u255A' + '\u2550'.repeat(30) + '\u255D',
			].join('\n')
		);
		return;
	}

	const config = getConfig();
	const roomConnected = room?.status === 'connected';
	const line = (label: string, value: string) => `\u2551 ${(label + value).padEnd(29)}\u2551`;

	console.log(
		[
			'\u2554' + '\u2550'.repeat(30) + '\u2557',
			'\u2551' + '       IMVU AI BOT'.padEnd(30) + '\u2551',
			'\u2560' + '\u2550'.repeat(30) + '\u2563',
			line('Account: ', account.username),
			line('IMVU ID: ', account.id),
			line('Room: ', config.roomId),
			'\u2551' + ''.padEnd(30) + '\u2551',
			line('IMVU:     ', `\u{1F7E2} Connected`),
			line('Room:     ', `${roomConnected ? '\u{1F7E2}' : '\u{1F534}'} ${roomConnected ? 'Connected' : 'Disconnected'}`),
			line('AI:       ', `${hasAi(config) ? '\u{1F7E2}' : '\u{1F7E1}'} ${hasAi(config) ? 'Enabled' : 'Fallback mode'}`),
			line('Memory:   ', '\u{1F7E2} Enabled'),
			'\u255A' + '\u2550'.repeat(30) + '\u255D',
		].join('\n')
	);
}

async function start(): Promise<void> {
	console.log('Starting IMVU AI Bot...');

	// Welcome state: who has been greeted already and when the next welcome
	// is allowed (see the WELCOME_* constants above).
	const welcomed = new Set<string>();
	const welcomeTimestamps: number[] = [];
	let welcomeReadyAt = 0;
	let lastWelcomeAt = 0;

	let config: BotConfig;
	try {
		config = getConfig();
	} catch (error) {
		if (error instanceof ConfigError) {
			console.error(`[ERROR] ${error.message}`);
			console.error('[INFO] Copy .env.example to .env and fill in your values.');
			process.exit(1);
			return;
		}
		throw error;
	}

	// [1/5] Authenticate
	console.log('\n[1/5] Authenticating IMVU account...');
	try {
		account = await login(config.username, config.password, config.twoFactorCode);
	} catch (error) {
		if (error instanceof AuthError) {
			console.error(`[ERROR] IMVU authentication failed: ${error.message}`);
		} else {
			console.error('[ERROR] IMVU authentication failed (unexpected error)');
		}
		process.exit(1);
	}

	console.log(`[✓] Logged in as ${account.username}`);
	console.log(`[✓] IMVU ID: ${account.id}`);

	registerSelfIds([account.id, account.legacyCid]);

	// [2/5] + [3/5] IMQ + room
	room = new RoomConnection(config, account);
	initPresence({ account, room });

	room.onStatus((status) => {
		if (status === 'connected') {
			chatbotEnabled = true;

			// Learn the room chat id immediately so "*" commands can be sent
			// before the first chat message arrives.
			const queueMatch = (room?.chatQueueName ?? '').match(/\/chat\/(\d+)/);
			if (queueMatch) {
				setRoomChatContext(Number(queueMatch[1]), account?.legacyCid ?? '');
			}
			setTimeout(() => void announcePresence(), 800);
			if (!presenceTimer) {
				presenceTimer = setInterval(() => {
					if (!account || !room || room.status !== 'connected') {
						return;
					}
					// Keep our participant record alive (server drops idle ones after ~4 min).
					account.client
						.request(`/chat/chat-${getConfig().roomId}/participants/user-${account.id}`, {
							method: 'POST',
							data: {},
						})
						.catch(() => {});
					void announcePresence();
				}, 45_000);
			}
			// Ignore "joined" updates for a moment: right after every
			// (re)connect the server reports ALL current participants, and
			// those are not newcomers to welcome.
			welcomeReadyAt = Date.now() + WELCOME_SETTLE_MS;
			if (booted) {
				console.log(`[✓] Room reconnected (${config.roomId})`);
				console.log('[✓] AI chatbot enabled');
			}
		} else if (status === 'disconnected') {
			chatbotEnabled = false;
			if (booted) {
				console.log('[WARN] Chatbot disabled until the room reconnects');
			}
		}
	});

	console.log('\n[2/5] Connecting to IMVU...');
	try {
		await room.connect();
	} catch (error) {
		console.error(`[ERROR] ${error instanceof Error ? error.message : String(error)}`);
		console.error(`[ERROR] Could not connect to room ${config.roomId}`);
		await shutdown(1);
		return;
	}
	console.log('[✓] Connected to IMVU realtime service');

	console.log('\n[3/5] Connecting to room...');
	console.log(
		`[✓] Room connected (${config.roomId}${room.roomName ? ` - ${room.roomName}` : ''})`
	);

	// Music service (room radio playback)
	musicService = new MusicService(account, config.roomId);
	await musicService.init();
	console.log('[✓] Music service initialized');

	// [4/5] AI
	console.log('\n[4/5] Initializing AI...');
	if (hasAi(config)) {
		console.log(`[✓] AI connected (model: ${config.aiModel} @ ${config.aiBaseUrl})`);
	} else {
		console.log('[WARN] No AI_API_KEY/OPENAI_API_KEY configured - running in fallback mode');
	}

	// [5/5] Chatbot wiring (only reachable because the room is connected)
	console.log('\n[5/5] Starting chatbot...');

	if (!room.mount) {
		console.error(`[ERROR] Room ${config.roomId} is not available - chatbot not enabled`);
		await shutdown(1);
		return;
	}

	// Observe live events on the wire so sending learns the room's
	// chatId and the bot's numeric user id (native room payload shape).
	// Listen on the room (it proxies the active mount, so listeners keep
	// working across rejoins).
	const self = account;
	room.on('message', (event: any) => {
		observeRoomEvent(event, self.legacyCid);
	});

	// Re-announce the outfit when someone new enters, so their client loads it.
	room.on('subscriberUpdate', (event: any) => {
		if (event?.action !== 'joined') {
			return;
		}
		const joinedId = String(event?.user_id ?? '').replace(/^user-/, '');
		if (!joinedId || joinedId === String(self.legacyCid) || joinedId === String(self.id)) {
			return;
		}
		if (Date.now() - getLastOutfitAnnounceAt() < 3_000) {
			return;
		}
		void announcePresence();
	});

	onRoomMessage(room, [account.id, account.legacyCid], async ({ userId, text }) => {
		if (!chatbotEnabled) {
			return;
		}

		console.log(`\nUser${userId}:`);
		console.log(text);

		// Music commands (prefix '!').
		const musicTrimmed = text.trim();
		if (musicTrimmed.startsWith('!')) {
			if (!musicService) {
				return;
			}
			const parts = musicTrimmed.slice(1).split(/\s+/);
			const cmd = (parts[0] || '').toLowerCase();
			const arg = parts.slice(1).join(' ').trim();
			let reply = '';
			try {
				switch (cmd) {
					case 'play':
					case 'p':
						if (!arg) {
							reply = 'Usage: !play <song name or URL>';
						} else {
							reply = await musicService.play(arg);
						}
						break;
					case 'skip':
					case 's':
						reply = await musicService.skip();
						break;
					case 'stop':
						reply = await musicService.stop();
						break;
					case 'np':
					case 'nowplaying':
						reply = musicService.nowPlaying();
						break;
					case 'queue':
					case 'q':
						reply = musicService.queueList();
						break;
					case 'radio':
						reply = await musicService.status();
						break;
					case 'help':
						reply =
							'Music: !play <song|url>, !skip, !stop, !np, !queue, !radio';
						break;
					default:
						return;
				}
			} catch (error) {
				reply = `Music error: ${String(error).slice(0, 100)}`;
			}
			if (reply && room?.mount) {
				try {
					await sendRoomMessage(room.mount, reply, config.maxReplyLength);
				} catch {
					// ignore
				}
			}
			return;
		}

		// Room seat commands: anyone can type "+sit", "+stand", "+position".
		const trimmed = text.trim().toLowerCase();
		const seatCommand = trimmed.match(/^\+(sit|stand)$/);
		const positionCommand = trimmed === '+position';
		if (seatCommand || positionCommand) {
			const replyText = positionCommand
				? 'Moved.'
				: seatCommand![1] === 'sit'
					? 'Sitting.'
					: 'Standing.';
			try {
				if (positionCommand) {
					await randomPosition();
				} else if (seatCommand![1] === 'sit') {
					await sit();
				} else {
					await stand();
				}
				if (room?.mount) {
					await sendRoomMessage(room.mount, replyText, config.maxReplyLength);
				}
			} catch {
				// ignore, keep chat alive
			}
			return;
		}

		try {
			const reply = await chatReply(userId, text);

			if (reply === null) {
				// Rate limited - ignore silently.
				return;
			}

			if (!room?.mount) {
				console.log('[WARN] Room connection lost before the reply could be sent');
				return;
			}

			// Send each sentence as its own line, with a typing delay between lines.
			const parts = splitReply(reply);
			for (let i = 0; i < parts.length; i++) {
				if (i > 0) {
					await humanDelay(parts[i]);
				}
				if (!room?.mount) {
					console.log('[WARN] Room connection lost before the reply could be sent');
					return;
				}
				await sendRoomMessage(room.mount, parts[i], config.maxReplyLength);
			}

			console.log(`\n${config.botName}:`);
			console.log(parts.join('\n'));
		} catch (error) {
			const message = String(error);
			if (message.includes('AI')) {
				console.error('[ERROR] AI API request failed');
			} else {
				console.error(`[ERROR] Could not send IMVU message: ${message.slice(0, 120)}`);
			}
		}
	});

	chatbotEnabled = true;
	console.log('[✓] Chatbot enabled');

	// Welcome newcomers to the room and tell them how to reach the bot.
	onUserJoined(room, [account.id, account.legacyCid], async (userId) => {
		if (!chatbotEnabled) {
			return;
		}

		const now = Date.now();

		// Skip the participant burst right after a (re)connect.
		if (now < welcomeReadyAt) {
			return;
		}

		// Welcome each user only once per session.
		if (welcomed.has(userId)) {
			return;
		}

		// Rate limits: minimum gap between welcomes + per-minute budget.
		while (welcomeTimestamps.length > 0 && now - welcomeTimestamps[0] > 60_000) {
			welcomeTimestamps.shift();
		}
		if (
			now - lastWelcomeAt < WELCOME_MIN_INTERVAL_MS ||
			welcomeTimestamps.length >= WELCOME_MAX_PER_MINUTE
		) {
			console.log(`[info] Welcome for user ${userId} skipped (rate limited)`);
			return;
		}

		if (!room?.mount) {
			console.log('[WARN] Room connection lost before the welcome could be sent');
			return;
		}

		// Auto-detect the room name from IMVU_ROOM_ID. ROOM_NAME is only a manual
		// override for rooms where IMVU does not return a name.
		const welcomeLines = buildWelcome(
			room.roomName || config.roomName || config.roomId,
			config.botName
		);

		try {
			for (let i = 0; i < welcomeLines.length; i++) {
				if (i > 0) {
					await humanDelay(welcomeLines[i]);
				}
				if (!room?.mount) {
					console.log('[WARN] Room connection lost before the welcome could be sent');
					return;
				}
				await sendRoomMessage(room.mount, welcomeLines[i], config.maxReplyLength);
			}
			welcomed.add(userId);
			lastWelcomeAt = now;
			welcomeTimestamps.push(now);

			console.log(`\n${config.botName} (welcoming user ${userId}):`);
			console.log(welcomeLines.join('\n'));
		} catch (error) {
			console.error(`[ERROR] Could not send welcome: ${String(error).slice(0, 120)}`);
		}
	});
	console.log('[✓] Welcome messages enabled');

	// Start friend request auto-accept if enabled
	if (config.autoAcceptFriends && account) {
		console.log('\n[6/6] Starting friend request auto-accept...');
		friendManager = createFriendRequestManager(account.client);
		friendManager.start();
		console.log('[✓] Friend request auto-accept enabled');
	} else {
		console.log('\n[6/6] Friend request auto-accept: OFF');
	}

	// 7. Set up inbox/private message handling if enabled
	if (config.autoReplyInbox && account && room) {
		console.log('\n[7/7] Setting up inbox message handling...');
		await setupInboxHandling(account, config, room);
		console.log('[✓] Inbox auto-reply enabled');
	} else {
		console.log('\n[7/7] Inbox auto-reply: OFF');
	}

	// Keep-alive ping
	setInterval(() => {
		if (room?.status === 'connected') {
			// Room is alive - nothing to do
		} else if (room?.status === 'disconnected') {
			console.log('[KEEP-ALIVE] Room disconnected, attempting reconnect...');
			room.connect().catch(() => {});
		}
	}, 30000);

	console.log('\n' + '='.repeat(32));
	console.log(`        ${config.botName.toUpperCase()} IS ONLINE`);
	console.log('='.repeat(32));
	console.log(`Room: ${config.roomId}`);
	console.log(`Account: ${account.username}`);
	console.log(`AI: ${hasAi(config) ? 'ONLINE' : 'FALLBACK MODE'}`);
	console.log(`Trigger: only replies when messages mention "${config.botName}"`);
	console.log('Welcomes: ENABLED (newcomers are greeted)');
	console.log('Inbox: ' + (config.autoReplyInbox ? 'ENABLED' : 'OFF') + ' (auto-reply to private messages)');
	console.log('Friends: ' + (config.autoAcceptFriends ? 'ENABLED' : 'OFF') + ' (auto-accept friend requests)');
	console.log('Chatbot: ENABLED');
	console.log('='.repeat(32));

	statusPanel();

	booted = true;

	startCommandLine({ getRoom: () => room, statusPanel, shutdown });
}

async function shutdown(code: number, explicitLogout = false): Promise<void> {
	// 1. Disable chatbot
	chatbotEnabled = false;

	if (presenceTimer) {
		clearInterval(presenceTimer);
		presenceTimer = null;
	}
	initPresence({ account: null, room: null });

	// 2. Stop friend request manager
	if (friendManager) {
		friendManager.stop();
		friendManager = null;
	}

	// 3. Stop inbox message subscription
	if (inboxMount) {
		inboxMount.removeAllListeners();
		inboxMount = null;
	}

	// Stop music playback (best-effort)
	if (musicService) {
		void musicService.shutdown().catch(() => {});
		musicService = null;
	}

	// 4 + 5. Leave room and close the realtime connection
	if (room) {
		room.disconnect();
		room = null;
	}

	// 6. Clear session data held in memory (persistent cookies remain for reuse)
	if (account) {
		await logout(account);
		account = null;
	}

	if (explicitLogout) {
		console.log('\nIMVU Login:     Disconnected');
		console.log('Logged out. The application has returned to the login state.');
	} else {
		console.log('\nShutting down...');
	}

	process.exit(code);
}

process.on('SIGINT', () => {
	void shutdown(0);
});

process.on('SIGTERM', () => {
	void shutdown(0);
});

process.on('unhandledRejection', (reason) => {
	const message = reason instanceof Error ? reason.message : String(reason);
	// Never echo raw errors here - they may contain tokens or cookies.
	console.error(`[ERROR] Unhandled failure: ${message.slice(0, 160)}`);
});

start().catch(async (error) => {
	console.error(`[ERROR] Fatal: ${error instanceof Error ? error.message : String(error)}`);
	await shutdown(1);
});

