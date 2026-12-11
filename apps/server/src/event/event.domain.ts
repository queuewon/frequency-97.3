// Pure functions of the event module: no IO, no clock (now is passed in).
import type { AnomalyRule } from './event.rules';

// Facts about one frequency at one moment, gathered by EventService.
export interface MatchContext {
  // MHz, one decimal place.
  frequency: number;
  // Current listener count on the frequency (0 or more).
  listenerCount: number;
  // Milliseconds since the listener count became exactly 1; null when the
  // count is not exactly 1.
  aloneForMs: number | null;
  // storyId of the story on air on this frequency; null when nothing is on air.
  onAirStoryId: string | null;
  now: Date;
}

// Rules whose conditions all hold for ctx, in table order (= priority).
// Only the rule's aloneForMs condition is multiplied by scale here; scaling
// durationMs/cooldownMs is the caller's job. Returns the original rule
// objects; [] when nothing matches. Never throws for valid input.
export function matchRules(
  rules: readonly AnomalyRule[],
  ctx: MatchContext,
  scale: number,
): AnomalyRule[] {
  void rules;
  void ctx;
  void scale;
  throw new Error('not implemented');
}

// true when now's hour in KST (UTC+9, no DST) is in [fromHour, toHourExclusive).
export function isWithinKstHours(now: Date, fromHour: number, toHourExclusive: number): boolean {
  void now;
  void fromHour;
  void toHourExclusive;
  throw new Error('not implemented');
}

// true for about one story in five: a deterministic hash of storyId % 5 === 0,
// so tests can pick ids that are (or are not) targets.
export function isReversalTarget(storyId: string): boolean {
  void storyId;
  throw new Error('not implemented');
}

// A line chosen deterministically from id: the same id always gives the same
// line. lines must be non-empty (throws otherwise).
export function pickLine(lines: readonly string[], id: string): string {
  void lines;
  void id;
  throw new Error('not implemented');
}

// formatFrequency(frequency) with exactly one digit replaced by ▒; the dot is
// kept (e.g. 97.3 -> "9▒.3"). Which digit is chosen deterministically from
// rumorId. The exact frequency must not be recoverable from the result alone.
export function maskFrequency(frequency: number, rumorId: string): string {
  void frequency;
  void rumorId;
  throw new Error('not implemented');
}

// event:active:<formatFrequency(f)>: JSON AnomalyPayload of the anomaly in
// progress on that frequency, PX = its durationMs. At most one per frequency.
export function activeKey(frequency: number): string {
  void frequency;
  throw new Error('not implemented');
}

// event:cooldown:<formatFrequency(f)>:<ruleId>: set NX with PX = the rule's
// scaled cooldown when the rule fires on that frequency.
export function cooldownKey(frequency: number, ruleId: string): string {
  void frequency;
  void ruleId;
  throw new Error('not implemented');
}

// Global rumor cooldown (SET NX PX = RUMOR_COOLDOWN_MS × scale).
// event:* keys are not cleared by radio's startup cleanup.
export const RUMOR_COOLDOWN_KEY = 'event:rumor:cooldown';

// EVENT_TIME_SCALE from the environment, same rule as BROADCAST_DURATION_SCALE:
// a positive finite number, or 1 when missing, blank, not a number, zero or negative.
export function parseTimeScale(raw: string | undefined): number {
  void raw;
  throw new Error('not implemented');
}
