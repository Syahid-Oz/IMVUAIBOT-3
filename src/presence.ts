/** Outfit and seat presence announcements (legacy "*" chat commands). */
import { getConfig } from './config';
import { ImvuAccount } from './imvu/auth';
import { RoomConnection } from './imvu/room';
import { sendRoomMessage } from './imvu/chat';

interface PresenceSource {
	account: ImvuAccount | null;
	room: RoomConnection | null;
}

let account: ImvuAccount | null = null;
let room: RoomConnection | null = null;
let avatarProducts: number[] = [];
let lastOutfitAnnounceAt = 0;
let seated = true;
let floorSeat = 2;
let currentSeat = { seat: 2, furni: 0 };
let moveMode: 'normal' | 'random' = 'normal';

export function initPresence(source: PresenceSource): void {
	account = source.account;
	room = source.room;
}

export function getLastOutfitAnnounceAt(): number {
	return lastOutfitAnnounceAt;
}

/** Tell the room which outfit the bot wears and which seat it takes. */
export async function announcePresence(): Promise<void> {
	if (!account || !room?.mount || room.status !== 'connected') {
		return;
	}

	try {
		if (avatarProducts.length === 0) {
			const res: any = await account.client.request(`/avatar/avatar-${account.id}`);
			const data = res.denormalized[res.id]?.data ?? {};
			const products = Array.isArray(data.products) ? data.products : [];
			avatarProducts = products
				.map((p: any) => Number(p.product_id ?? String(p.id ?? '').split('-').pop()))
				.filter((n: number) => Number.isFinite(n) && n > 0);
		}

		if (avatarProducts.length > 0 && room.mount) {
			const outfit = avatarProducts.join(' ');
			await sendRoomMessage(room.mount, `*putOnOutfit ${outfit}`, 10_000);
			await sendRoomMessage(room.mount, `*use ${outfit}`, 10_000);
			lastOutfitAnnounceAt = Date.now();
			console.log(`[✓] Outfit announced to the room (${avatarProducts.length} items)`);
		}

		const target = await pickSeat(account);
		if (target && room.mount) {
			await sendRoomMessage(
				room.mount,
				`*msg SeatAssignment ${target.seat} ${account.legacyCid} ${target.seat} ${target.furni}`,
				10_000
			);
			currentSeat = target;
			console.log(
				target.furni > 0
					? `[✓] Sitting on furniture ${target.furni}, seat ${target.seat}`
					: `[✓] Standing at seat ${target.seat}`
			);
		}
	} catch (error) {
		console.log(`[WARN] Could not announce outfit: ${String(error).slice(0, 100)}`);
	}
}

async function pickSeat(
	account: ImvuAccount
): Promise<{ seat: number; furni: number } | null> {
	let seatNumber = 0;
	let seatFurniId = 0;

	try {
		const all: any = await account.client.request(
			`/chat/chat-${getConfig().roomId}/participants`
		);
		const furniCounts = new Map<number, number>();
		const occupied = new Map<number, Set<number>>();
		let ownSeat: { seat: number; furni: number } | null = null;

		for (const [id, res] of Object.entries<any>(all.denormalized ?? {})) {
			if (!id.includes('/participants/user-')) {
				continue;
			}
			const pd = res?.data ?? {};
			const userId = id.split('/participants/user-')[1];
			const seat = Number(pd.seat_number ?? 0);
			const furni = Number(pd.seat_furni_id ?? 0);
			if (String(userId) === String(account.id)) {
				ownSeat = { seat, furni };
				if (seat > 0 && furni === 0) {
					floorSeat = seat;
				}
				continue;
			}
			if (furni > 0) {
				furniCounts.set(furni, (furniCounts.get(furni) ?? 0) + 1);
				if (seat > 0) {
					if (!occupied.has(furni)) occupied.set(furni, new Set());
					occupied.get(furni)!.add(seat);
				}
			}
		}

		let targetFurni = 0;
		let bestCount = 0;
		for (const [furni, count] of furniCounts) {
			if (count > bestCount) {
				bestCount = count;
				targetFurni = furni;
			}
		}

		if (seated && moveMode === 'random') {
			moveMode = 'normal';
			const useFurniture = targetFurni > 0 && Math.random() < 0.5;
			if (useFurniture) {
				const taken = occupied.get(targetFurni) ?? new Set<number>();
				let maxSeat = 3;
				for (const n of taken) maxSeat = Math.max(maxSeat, n);
				const free: number[] = [];
				for (let n = 1; n <= maxSeat; n++) {
					if (!taken.has(n)) free.push(n);
				}
				if (free.length > 0) {
					seatNumber = free[Math.floor(Math.random() * free.length)];
					seatFurniId = targetFurni;
				}
			}
			if (seatNumber === 0) {
				seatNumber = 1 + Math.floor(Math.random() * 4);
				seatFurniId = 0;
			}
		} else if (seated && targetFurni > 0) {
			const taken = occupied.get(targetFurni) ?? new Set<number>();
			let maxSeat = 3;
			for (const n of taken) maxSeat = Math.max(maxSeat, n);
			for (let n = 1; n <= maxSeat; n++) {
				if (!taken.has(n)) {
					seatNumber = n;
					seatFurniId = targetFurni;
					break;
				}
			}
		}

		if (seatNumber === 0) {
			if (!seated) {
				seatNumber =
					ownSeat && ownSeat.furni === 0 && ownSeat.seat > 0 ? ownSeat.seat : floorSeat;
				seatFurniId = 0;
			} else if (ownSeat && ownSeat.seat > 0) {
				seatNumber = ownSeat.seat;
				seatFurniId = ownSeat.furni;
			}
		}
	} catch {
		// keep defaults
	}

	return seatNumber > 0 ? { seat: seatNumber, furni: seatFurniId } : null;
}

export async function sit(): Promise<void> {
	seated = true;
	moveMode = 'normal';
	await announcePresence();
}

export async function stand(): Promise<void> {
	seated = false;
	moveMode = 'normal';
	await announcePresence();
}

export async function randomPosition(): Promise<void> {
	seated = true;
	moveMode = 'random';
	await announcePresence();
}
