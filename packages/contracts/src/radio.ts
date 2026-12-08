import type { WsAck } from './common.js';

// Frequencies are MHz with one decimal place (e.g. 97.3).
// The server normalizes with Math.round(f * 10) / 10 before comparing or keying.
export const FREQUENCY_MIN = 87.5;
export const FREQUENCY_MAX = 108.0;
export const FREQUENCY_STEP = 0.1;

export const RadioEvent = {
  // client → server: switch this socket's frequency; server moves the session
  // to the new frequency room and updates the per-frequency listener set in Redis.
  Tune: 'radio:tune',
  // server → clients in the frequency room: that frequency's listener count changed
  // (tune in/out or disconnect), read from the per-frequency listener set in Redis.
  Listeners: 'radio:listeners',
} as const;
export type RadioEvent = (typeof RadioEvent)[keyof typeof RadioEvent];

export const RadioErrorCode = {
  FrequencyOutOfRange: 'RADIO_FREQUENCY_OUT_OF_RANGE',
} as const;
export type RadioErrorCode = (typeof RadioErrorCode)[keyof typeof RadioErrorCode];

export interface RadioTunePayload {
  frequency: number;
}

export interface RadioTuneResult {
  // Normalized frequency the server actually tuned to.
  frequency: number;
}

export type RadioTuneAck = WsAck<RadioTuneResult, RadioErrorCode>;

export interface RadioListenersPayload {
  frequency: number;
  count: number;
}
