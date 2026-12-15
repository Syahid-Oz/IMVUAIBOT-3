/**
 * Control the room's radio (web_radio media player) via the IMVU REST API.
 *
 * IMVU rooms expose a built-in radio that plays a single audio stream for
 * everyone in the room. Changing it requires the bot account to be a room
 * moderator (or the owner). The stream URL must be an HTTPS URL that IMVU's
 * player can read as MP3 (IMVU Classic uses mpg123, so MP3 only).
 *
 * The helpers here resolve the room's web_radio player and POST the
 * update/start/stop actions, mirroring @imvu/client's Room.radio() /
 * RoomRadio without depending on the newer client version.
 */
import { ImvuAccount } from './auth';

export interface RoomRadioState {
	stationUrl: string;
	stationName: string;
	status: string; // 'playing' | 'stopped' | ...
	playing: boolean;
}

export interface RoomRadioController {
	readonly playerUrl: string;
	setStation(url: string, name?: string): Promise<void>;
	start(): Promise<void>;
	stop(): Promise<void>;
	refresh(): Promise<RoomRadioState>;
}

class Controller implements RoomRadioController {
	constructor(
		public readonly playerUrl: string,
		private readonly client: ImvuAccount['client']
	) {}

	async setStation(url: string, name = ''): Promise<void> {
		await this.client.request(this.playerUrl, {
			method: 'POST',
			data: { action: 'update_radio', station_url: url, station_name: name },
		});
	}

	async start(): Promise<void> {
		await this.client.request(this.playerUrl, {
			method: 'POST',
			data: { action: 'start_radio' },
		});
	}

	async stop(): Promise<void> {
		await this.client.request(this.playerUrl, {
			method: 'POST',
			data: { action: 'stop_radio' },
		});
	}

	async refresh(): Promise<RoomRadioState> {
		const response = await this.client.request(this.playerUrl);
		const node =
			response.denormalized[response.id] ??
			response.denormalized[this.playerUrl];
		const data = (node?.data ?? {}) as Record<string, any>;
		const state = (data.current_state ?? {}) as Record<string, any>;
		const status = String(state.status ?? 'stopped');
		return {
			stationUrl: String(state.station_url ?? ''),
			stationName: String(state.station_name ?? ''),
			status,
			playing: status === 'playing',
		};
	}
}

/**
 * Resolve the room's web_radio player controller, or null when the room has
 * no radio (or it could not be read). Requires the bot to be able to read
 * the room resource.
 */
export async function getRoomRadio(
	account: ImvuAccount,
	roomId: string
): Promise<RoomRadioController | null> {
	const client = account.client;

	let mediaExperience: string | null = null;
	try {
		const roomResponse = await client.request(`/room/room-${roomId}`);
		const roomNode =
			roomResponse.denormalized[roomResponse.id] ??
			roomResponse.denormalized[`/room/room-${roomId}`];
		mediaExperience = (roomNode?.relations?.media_experience as string) ?? null;
	} catch {
		return null;
	}
	if (!mediaExperience) return null;

	let mediaPlayers: string | null = null;
	try {
		const expResponse = await client.request(mediaExperience);
		const expNode =
			expResponse.denormalized[expResponse.id] ??
			expResponse.denormalized[mediaExperience];
		mediaPlayers = (expNode?.relations?.media_players as string) ?? null;
	} catch {
		return null;
	}
	if (!mediaPlayers) return null;

	let playerUrl: string | null = null;
	try {
		const playersResponse = await client.request(mediaPlayers);
		const collectionNode =
			playersResponse.denormalized[playersResponse.id] ??
			playersResponse.denormalized[mediaPlayers];
		const items = (collectionNode?.data?.items ?? []) as string[];
		for (const edgeUrl of items) {
			const edge = playersResponse.denormalized[edgeUrl];
			const ref = (edge?.relations?.ref as string) ?? edgeUrl;
			const node = playersResponse.denormalized[ref] ?? edge;
			const data = (node?.data ?? {}) as Record<string, any>;
			const provider =
				data?.type?.provider ?? data?.provider ?? edge?.data?.type?.provider;
			if (provider === 'web_radio') {
				playerUrl = ref;
				break;
			}
		}
	} catch {
		return null;
	}
	if (!playerUrl) return null;

	return new Controller(playerUrl, client);
}