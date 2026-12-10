import type { RadioTunePayload, StorySubmitPayload } from '@frequency/contracts';

// Shape-only checks for untrusted WS payloads. Domain rules (frequency range,
// content length, ...) belong to the radio/story services; the gateway only
// rejects payloads that do not even match the contract types.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isRadioTunePayload(value: unknown): value is RadioTunePayload {
  return isRecord(value) && typeof value.frequency === 'number' && Number.isFinite(value.frequency);
}

export function isStorySubmitPayload(value: unknown): value is StorySubmitPayload {
  return (
    isRecord(value) &&
    typeof value.clientRequestId === 'string' &&
    value.clientRequestId.length > 0 &&
    typeof value.content === 'string' &&
    (value.nickname === undefined || typeof value.nickname === 'string')
  );
}
