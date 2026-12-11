// Pure functions of the event module: no IO, no clock (now is passed in).
import {
  FREQUENCY_MAX,
  FREQUENCY_MIN,
  FREQUENCY_STEP,
  formatFrequency,
} from '@frequency/contracts';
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

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const MASK_CHAR = '▒';

// FNV-1a (32-bit) over the UTF-16 units: deterministic across processes, so
// the same id always gives the same choice on every server and in tests.
function hashString(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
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
  return rules.filter((rule) => ruleMatches(rule, ctx, scale));
}

function ruleMatches(rule: AnomalyRule, ctx: MatchContext, scale: number): boolean {
  if (
    rule.frequency !== undefined &&
    formatFrequency(rule.frequency) !== formatFrequency(ctx.frequency)
  ) {
    return false;
  }
  if (ctx.listenerCount < rule.minListeners) return false;
  if (rule.aloneForMs !== undefined) {
    if (ctx.listenerCount !== 1 || ctx.aloneForMs === null) return false;
    if (ctx.aloneForMs < rule.aloneForMs * scale) return false;
  }
  if (rule.requiresReversalTarget) {
    if (ctx.onAirStoryId === null || !isReversalTarget(ctx.onAirStoryId)) return false;
  }
  if (rule.kstHours !== undefined) {
    const [from, toExclusive] = rule.kstHours;
    if (!isWithinKstHours(ctx.now, from, toExclusive)) return false;
  }
  return true;
}

// true when now's hour in KST (UTC+9, no DST) is in [fromHour, toHourExclusive).
// Computed from the epoch time, never from the server's local time zone.
export function isWithinKstHours(now: Date, fromHour: number, toHourExclusive: number): boolean {
  const hour = new Date(now.getTime() + KST_OFFSET_MS).getUTCHours();
  return hour >= fromHour && hour < toHourExclusive;
}

// true for about one story in five: a deterministic hash of storyId % 5 === 0,
// so tests can pick ids that are (or are not) targets.
export function isReversalTarget(storyId: string): boolean {
  return hashString(storyId) % 5 === 0;
}

// A line chosen deterministically from id: the same id always gives the same
// line. lines must be non-empty (throws otherwise).
export function pickLine(lines: readonly string[], id: string): string {
  if (lines.length === 0) throw new Error('pickLine: lines must not be empty');
  return lines[hashString(id) % lines.length];
}

// formatFrequency(frequency) with exactly one digit replaced by ▒; the dot is
// kept (e.g. 97.3 -> "9▒.3"). The exact frequency must not be recoverable
// from the result, given the public range FREQUENCY_MIN..FREQUENCY_MAX: only
// a digit whose ten replacements leave at least two valid frequencies
// (maskCandidates) may be masked, e.g. never the 9 of 97.3 ("▒7.3" -> only
// 97.3). Which candidate is chosen deterministically from the formatted
// frequency itself, so every rumor about one frequency masks the same digit:
// overlaying several hints for it never narrows it down further.
// Every in-range frequency has at least one such digit (the ones digit
// always qualifies; checked over the whole range in the spec). Throws for a
// frequency without one, which can only be out of range.
export function maskFrequency(frequency: number): string {
  const exact = formatFrequency(frequency);
  const positions = [...exact].flatMap((_, index) =>
    maskCandidates(exact, index).length >= 2 ? [index] : [],
  );
  if (positions.length === 0) {
    throw new Error(`maskFrequency: no digit of ${exact} can be masked safely`);
  }
  const index = positions[hashString(exact) % positions.length];
  return exact.slice(0, index) + MASK_CHAR + exact.slice(index + 1);
}

// The valid frequencies (formatFrequency strings) that "formatted with the
// digit at index replaced by 0-9" can stand for: in FREQUENCY_MIN..
// FREQUENCY_MAX, on the FREQUENCY_STEP grid, and written exactly as
// formatFrequency writes them (so "07.3" is not 7.3). [] when index is not a
// digit. Exported for tests.
export function maskCandidates(formatted: string, index: number): string[] {
  if (!/^[0-9]$/.test(formatted[index] ?? '')) return [];
  const candidates: string[] = [];
  for (let digit = 0; digit <= 9; digit++) {
    const text = formatted.slice(0, index) + String(digit) + formatted.slice(index + 1);
    if (isValidFrequencyText(text)) candidates.push(text);
  }
  return candidates;
}

function isValidFrequencyText(text: string): boolean {
  const value = Number(text);
  if (!Number.isFinite(value) || formatFrequency(value) !== text) return false;
  const steps = Math.round((value - FREQUENCY_MIN) / FREQUENCY_STEP);
  const onGrid = formatFrequency(FREQUENCY_MIN + steps * FREQUENCY_STEP) === text;
  return onGrid && steps >= 0 && value <= FREQUENCY_MAX + FREQUENCY_STEP / 2;
}

// event:active:<formatFrequency(f)>: JSON AnomalyPayload of the anomaly in
// progress on that frequency, PX = its durationMs. At most one per frequency.
export function activeKey(frequency: number): string {
  return `event:active:${formatFrequency(frequency)}`;
}

// event:cooldown:<formatFrequency(f)>:<ruleId>: set NX with PX = the rule's
// scaled cooldown when the rule fires on that frequency.
export function cooldownKey(frequency: number, ruleId: string): string {
  return `event:cooldown:${formatFrequency(frequency)}:${ruleId}`;
}

// SCAN MATCH patterns for the admin inspection.
export const ACTIVE_KEY_PATTERN = 'event:active:*';
export const COOLDOWN_KEY_PATTERN = 'event:cooldown:*';

// Frequency of an event:active key found by SCAN, or null when activeKey
// would not build that key (round trip, like story's frequencyFromOnAirKey).
export function frequencyFromActiveKey(key: string): number | null {
  const prefix = 'event:active:';
  if (!key.startsWith(prefix)) return null;
  const frequency = parseKeyNumber(key.slice(prefix.length));
  if (frequency === null) return null;
  return activeKey(frequency) === key ? frequency : null;
}

// { frequency, ruleId } of an event:cooldown key found by SCAN, or null when
// cooldownKey would not build that key. The frequency part has no ':' but a
// ruleId may contain dots (cursed-104.4), so split at the first ':' after the
// prefix and confirm with cooldownKey(frequency, ruleId) === key.
export function parseCooldownKey(key: string): { frequency: number; ruleId: string } | null {
  const prefix = 'event:cooldown:';
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const separator = rest.indexOf(':');
  if (separator <= 0) return null;
  const frequency = parseKeyNumber(rest.slice(0, separator));
  const ruleId = rest.slice(separator + 1);
  if (frequency === null || ruleId === '') return null;
  return cooldownKey(frequency, ruleId) === key ? { frequency, ruleId } : null;
}

// SCAN COUNT hint for the admin inspection (keys examined per round trip).
export const EVENT_SCAN_COUNT = 500;

// Number(text) when finite. The round trip in the callers rejects every text
// formatFrequency would not write (blank, '97.30', '1e2', ...).
function parseKeyNumber(text: string): number | null {
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

// Global rumor cooldown (SET NX PX = RUMOR_COOLDOWN_MS × scale).
// event:* keys are not cleared by radio's startup cleanup.
export const RUMOR_COOLDOWN_KEY = 'event:rumor:cooldown';

// EVENT_TIME_SCALE from the environment, same rule as BROADCAST_DURATION_SCALE:
// a positive finite number, or 1 when missing, blank, not a number, zero or negative.
export function parseTimeScale(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 1;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : 1;
}

// A base duration multiplied by scale, as a whole number of milliseconds of at
// least 1 (Redis PX and the payload's durationMs must be positive integers).
export function scaleMs(baseMs: number, scale: number): number {
  return Math.max(1, Math.round(baseMs * scale));
}
