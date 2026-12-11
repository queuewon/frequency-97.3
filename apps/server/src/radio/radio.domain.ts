// Pure radio domain logic: no IO, no Nest. RadioService does the Redis IO.
import {
  CommonErrorCode,
  FREQUENCY_MAX,
  FREQUENCY_MIN,
  RadioErrorCode,
  formatFrequency,
  type RadioListenersPayload,
  type WsError,
} from '@frequency/contracts';

// Redis key prefixes owned by the radio module.
export const SOCKET_KEY_PREFIX = 'radio:socket:';
export const LISTENERS_KEY_PREFIX = 'radio:listeners:';

// SCAN MATCH patterns for every volatile radio key. Used by the startup purge,
// which assumes a single server instance (see radio.cleanup.ts).
export const RADIO_KEY_PATTERNS: readonly string[] = [
  `${SOCKET_KEY_PREFIX}*`,
  `${LISTENERS_KEY_PREFIX}*`,
];

export type FrequencyValidation =
  { ok: true; frequency: number } | { ok: false; error: WsError<RadioErrorCode | CommonErrorCode> };

// One decimal place (MHz), as specified in contracts.
export function normalizeFrequency(frequency: number): number {
  return Math.round(frequency * 10) / 10;
}

// Accepts unknown because the WS payload is not validated before it reaches us.
// The range check runs on the normalized value, so 87.46 (-> 87.5) is accepted.
export function validateFrequency(input: unknown): FrequencyValidation {
  if (typeof input !== 'number' || !Number.isFinite(input)) {
    return {
      ok: false,
      error: {
        code: CommonErrorCode.ValidationFailed,
        message: 'frequency must be a finite number',
      },
    };
  }
  const frequency = normalizeFrequency(input);
  if (frequency < FREQUENCY_MIN || frequency > FREQUENCY_MAX) {
    return {
      ok: false,
      error: {
        code: RadioErrorCode.FrequencyOutOfRange,
        message: `frequency must be between ${FREQUENCY_MIN} and ${FREQUENCY_MAX}`,
      },
    };
  }
  return { ok: true, frequency };
}

export function socketKey(socketId: string): string {
  return `${SOCKET_KEY_PREFIX}${socketId}`;
}

// Suffix is contracts' formatFrequency, the same string the TUNE script stores
// as the socket's value, so the script can rebuild the previous set key from it.
export function listenersKey(frequency: number): string {
  return `${LISTENERS_KEY_PREFIX}${formatFrequency(frequency)}`;
}

// SCAN MATCH pattern for every listener set (admin snapshot, radio.service listListeners).
export const LISTENERS_KEY_PATTERN = `${LISTENERS_KEY_PREFIX}*`;

// Frequency of a listener-set key found by SCAN, or null when the key is not
// one that listenersKey would build (e.g. 'radio:listeners:97.30' or a foreign
// key). Round trip: listenersKey(result) === key, same as story's
// frequencyFromOnAirKey, so a key rebuilt from the result is the same key.
export function frequencyFromListenersKey(key: string): number | null {
  if (!key.startsWith(LISTENERS_KEY_PREFIX)) return null;
  const frequency = Number(key.slice(LISTENERS_KEY_PREFIX.length));
  if (!Number.isFinite(frequency)) return null;
  return listenersKey(frequency) === key ? frequency : null;
}

// SCAN COUNT hint for listListeners (keys examined per round trip).
export const LISTENERS_SCAN_COUNT = 500;

export function parseStoredFrequency(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// The frequency a tune actually left: null if the socket was not tuned or
// re-tuned to the same frequency (no room change, no extra broadcast needed).
export function resolveLeftFrequency(previous: number | null, next: number): number | null {
  return previous !== null && previous !== next ? previous : null;
}

export function toListenersPayload(frequency: number, count: number): RadioListenersPayload {
  return { frequency, count };
}
