import { formatFrequency } from '@frequency/contracts';

// Socket.IO room naming. One room per frequency: `freq:<MHz with one decimal>`,
// e.g. 97.3 → "freq:97.3", 100 → "freq:100.0". formatFrequency keeps the name stable
// even if a caller passes an un-normalized float (97.30000000000001 → "freq:97.3").
// Rooms are a gateway-internal detail; clients never see or send room names.
export const FREQUENCY_ROOM_PREFIX = 'freq:';

export function frequencyRoom(frequency: number): string {
  return `${FREQUENCY_ROOM_PREFIX}${formatFrequency(frequency)}`;
}

export function isFrequencyRoom(room: string): boolean {
  return room.startsWith(FREQUENCY_ROOM_PREFIX);
}
