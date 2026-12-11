import {
  FREQUENCY_MAX,
  FREQUENCY_MIN,
  FREQUENCY_STEP,
  formatFrequency,
} from '@frequency/contracts';
import {
  ACTIVE_KEY_PATTERN,
  activeKey,
  COOLDOWN_KEY_PATTERN,
  cooldownKey,
  frequencyFromActiveKey,
  parseCooldownKey,
  isReversalTarget,
  isWithinKstHours,
  type MatchContext,
  maskCandidates,
  maskFrequency,
  matchRules,
  parseTimeScale,
  pickLine,
  scaleMs,
} from './event.domain';
import { ANOMALY_RULES, type AnomalyRule } from './event.rules';

// Fixed ids: isReversalTarget is deterministic, so these never change.
const TARGET_STORY = 'story-2';
const NON_TARGET_STORY = 'story-0';

// 2026-12-11 12:00 KST (03:00 UTC): outside the witching hour.
const NOON_KST = new Date(Date.UTC(2026, 11, 11, 3, 0));
// 2026-12-11 03:30 KST (2026-12-10 18:30 UTC): inside the witching hour.
const WITCHING_KST = new Date(Date.UTC(2026, 11, 10, 18, 30));

const ctx = (overrides: Partial<MatchContext> = {}): MatchContext => ({
  frequency: 97.3,
  listenerCount: 2,
  aloneForMs: null,
  onAirStoryId: null,
  now: NOON_KST,
  ...overrides,
});

const rule = (id: string): AnomalyRule => {
  const found = ANOMALY_RULES.find((r) => r.id === id);
  if (!found) throw new Error(`no rule ${id}`);
  return found;
};

const matchedIds = (context: MatchContext, scale = 1) =>
  matchRules(ANOMALY_RULES, context, scale).map((r) => r.id);

describe('isWithinKstHours', () => {
  // Built with Date.UTC so the result never depends on the machine's time zone.
  const at = (utcDay: number, utcHour: number, utcMinute: number) =>
    new Date(Date.UTC(2026, 11, utcDay, utcHour, utcMinute));

  it.each([
    ['02:59 KST', at(10, 17, 59), false],
    ['03:00 KST', at(10, 18, 0), true],
    ['03:59 KST', at(10, 18, 59), true],
    ['04:00 KST', at(10, 19, 0), false],
  ])('%s is %s for [3, 4)', (_label, now, expected) => {
    expect(isWithinKstHours(now, 3, 4)).toBe(expected);
  });

  it('uses the KST date across UTC midnight', () => {
    // 2026-12-11 23:30 UTC = 2026-12-12 08:30 KST.
    expect(isWithinKstHours(at(11, 23, 30), 8, 9)).toBe(true);
    // 2026-12-11 14:59 UTC = 23:59 KST; 15:00 UTC = 00:00 KST of the next day.
    expect(isWithinKstHours(at(11, 14, 59), 0, 1)).toBe(false);
    expect(isWithinKstHours(at(11, 15, 0), 0, 1)).toBe(true);
    expect(isWithinKstHours(at(11, 15, 0), 23, 24)).toBe(false);
  });
});

describe('matchRules', () => {
  it('returns [] when nothing matches', () => {
    expect(matchedIds(ctx({ listenerCount: 2 }))).toEqual([]);
    expect(matchedIds(ctx({ listenerCount: 0, now: WITCHING_KST }))).toEqual([]);
  });

  it('returns the original rule objects', () => {
    const [matched] = matchRules(ANOMALY_RULES, ctx({ listenerCount: 3 }), 1);
    expect(matched).toBe(rule('crowd'));
  });

  describe('witching-hour', () => {
    it('matches 03:xx KST with one listener', () => {
      expect(matchedIds(ctx({ listenerCount: 1, now: WITCHING_KST }))).toContain('witching-hour');
    });

    it('does not match outside 03:xx KST or without listeners', () => {
      expect(matchedIds(ctx({ listenerCount: 1 }))).not.toContain('witching-hour');
      expect(matchedIds(ctx({ listenerCount: 0, now: WITCHING_KST }))).not.toContain(
        'witching-hour',
      );
    });
  });

  describe('reversed-broadcast', () => {
    it('matches when the on-air story is a reversal target', () => {
      expect(matchedIds(ctx({ onAirStoryId: TARGET_STORY }))).toEqual(['reversed-broadcast']);
    });

    it('does not match a non-target story, nothing on air, or no listeners', () => {
      expect(matchedIds(ctx({ onAirStoryId: NON_TARGET_STORY }))).toEqual([]);
      expect(matchedIds(ctx({ onAirStoryId: null }))).toEqual([]);
      expect(matchedIds(ctx({ listenerCount: 0, onAirStoryId: TARGET_STORY }))).toEqual([]);
    });
  });

  describe('ghost-listener', () => {
    const alone = (aloneForMs: number | null, listenerCount = 1) =>
      ctx({ listenerCount, aloneForMs });

    it('matches at exactly 60 s alone and later', () => {
      expect(matchedIds(alone(60_000))).toEqual(['ghost-listener']);
      expect(matchedIds(alone(600_000))).toEqual(['ghost-listener']);
    });

    it('does not match just under 60 s or when not alone', () => {
      expect(matchedIds(alone(59_999))).toEqual([]);
      expect(matchedIds(alone(null))).toEqual([]);
      expect(matchedIds(alone(60_000, 2))).toEqual([]);
    });

    it('scales the alone threshold', () => {
      expect(matchedIds(alone(30_000), 0.5)).toEqual(['ghost-listener']);
      expect(matchedIds(alone(29_999), 0.5)).toEqual([]);
    });
  });

  describe('cursed-104.4', () => {
    it('matches 104.4 with one listener, including float noise', () => {
      expect(matchedIds(ctx({ frequency: 104.4, listenerCount: 1 }))).toEqual(['cursed-104.4']);
      expect(matchedIds(ctx({ frequency: 104.40000001, listenerCount: 1 }))).toEqual([
        'cursed-104.4',
      ]);
    });

    it('does not match other frequencies or 104.4 without listeners', () => {
      expect(matchedIds(ctx({ frequency: 104.5, listenerCount: 1 }))).toEqual([]);
      expect(matchedIds(ctx({ frequency: 104.4, listenerCount: 0 }))).toEqual([]);
    });
  });

  describe('crowd', () => {
    it('matches three or more listeners on any frequency', () => {
      expect(matchedIds(ctx({ listenerCount: 3 }))).toEqual(['crowd']);
      expect(matchedIds(ctx({ frequency: 88.1, listenerCount: 10 }))).toEqual(['crowd']);
    });

    it('does not match two listeners', () => {
      expect(matchedIds(ctx({ listenerCount: 2 }))).toEqual([]);
    });
  });

  it('keeps table order when several rules match', () => {
    expect(
      matchedIds(
        ctx({
          frequency: 104.4,
          listenerCount: 3,
          onAirStoryId: TARGET_STORY,
          now: WITCHING_KST,
        }),
      ),
    ).toEqual(['witching-hour', 'reversed-broadcast', 'cursed-104.4', 'crowd']);
  });
});

describe('isReversalTarget', () => {
  it('is deterministic', () => {
    expect(isReversalTarget(TARGET_STORY)).toBe(true);
    expect(isReversalTarget(TARGET_STORY)).toBe(true);
    expect(isReversalTarget(NON_TARGET_STORY)).toBe(false);
  });

  it('selects roughly one story in five', () => {
    const ids = Array.from(
      { length: 1000 },
      (_, i) => `65f1c0de${i.toString(16).padStart(16, '0')}`,
    );
    const targets = ids.filter(isReversalTarget).length;
    expect(targets).toBeGreaterThan(150);
    expect(targets).toBeLessThan(250);
  });
});

describe('pickLine', () => {
  const lines = ['a', 'b', 'c'];

  it('gives the same line for the same id', () => {
    expect(pickLine(lines, 'id-1')).toBe(pickLine(lines, 'id-1'));
    expect(lines).toContain(pickLine(lines, 'id-1'));
  });

  it('spreads ids over the lines', () => {
    const picked = new Set(Array.from({ length: 50 }, (_, i) => pickLine(lines, `id-${i}`)));
    expect(picked).toEqual(new Set(lines));
  });

  it('throws on an empty list', () => {
    expect(() => pickLine([], 'id')).toThrow();
  });
});

describe('maskFrequency', () => {
  // Every frequency a listener can tune to: 87.5..108.0 in 0.1 steps.
  const ALL_FREQUENCIES = Array.from(
    { length: Math.round((FREQUENCY_MAX - FREQUENCY_MIN) / FREQUENCY_STEP) + 1 },
    (_, i) => Number(formatFrequency(FREQUENCY_MIN + i * FREQUENCY_STEP)),
  );
  // What a reader who knows the public range can make of a masked hint.
  const possibleFrequencies = (masked: string) =>
    maskCandidates(masked.replace('▒', '0'), masked.indexOf('▒'));

  it('covers the whole public range', () => {
    expect(ALL_FREQUENCIES).toHaveLength(206);
    expect(ALL_FREQUENCIES[0]).toBe(87.5);
    expect(ALL_FREQUENCIES.at(-1)).toBe(108);
  });

  it('always has a safe digit: the ones digit qualifies for every frequency', () => {
    for (const frequency of ALL_FREQUENCIES) {
      const exact = formatFrequency(frequency);
      expect(maskCandidates(exact, exact.indexOf('.') - 1).length).toBeGreaterThanOrEqual(2);
    }
  });

  it('never reveals the exact frequency, for every frequency', () => {
    for (const frequency of ALL_FREQUENCIES) {
      const exact = formatFrequency(frequency);
      const masked = maskFrequency(frequency);
      // (a) exactly one ▒, same length, dot kept
      expect([...masked].filter((c) => c === '▒')).toHaveLength(1);
      expect(masked).toHaveLength(exact.length);
      expect(masked.indexOf('.')).toBe(exact.indexOf('.'));
      // (b) at least two in-range frequencies fit the hint
      const possible = possibleFrequencies(masked);
      expect(possible.length).toBeGreaterThanOrEqual(2);
      // (c) one of them is the real frequency
      expect(possible).toContain(exact);
    }
  });

  it('masks the same digit every time for a frequency, so hints cannot be overlaid', () => {
    for (const frequency of ALL_FREQUENCIES) {
      const masked = maskFrequency(frequency);
      expect(maskFrequency(frequency)).toBe(masked);
      expect(maskFrequency(Number(formatFrequency(frequency)))).toBe(masked);
    }
  });

  it('never masks a digit that would give the frequency away', () => {
    // ▒7.3 can only be 97.3; 108.▒ only 108.0; 1▒8.0 only 108.0.
    expect(maskFrequency(97.3)).toBe('9▒.3');
    expect(maskFrequency(108)).toBe('10▒.0');
  });

  it('normalizes float noise like formatFrequency', () => {
    expect(maskFrequency(97.30000001)).toBe(maskFrequency(97.3));
  });

  it('throws for a frequency with no safe digit (only possible out of range)', () => {
    expect(() => maskFrequency(5.5)).toThrow();
  });
});

describe('maskCandidates', () => {
  it('lists the in-range, correctly written frequencies for a digit position', () => {
    expect(maskCandidates('97.3', 0)).toEqual(['97.3']);
    expect(maskCandidates('97.3', 1)).toEqual([
      '90.3',
      '91.3',
      '92.3',
      '93.3',
      '94.3',
      '95.3',
      '96.3',
      '97.3',
      '98.3',
      '99.3',
    ]);
    expect(maskCandidates('87.3', 3)).toEqual(['87.5', '87.6', '87.7', '87.8', '87.9']);
    expect(maskCandidates('108.0', 4)).toEqual(['108.0']);
  });

  it('is empty for the dot', () => {
    expect(maskCandidates('97.3', 2)).toEqual([]);
  });
});

describe('keys', () => {
  it('use formatFrequency', () => {
    expect(activeKey(97.30000001)).toBe('event:active:97.3');
    expect(activeKey(88)).toBe('event:active:88.0');
    expect(cooldownKey(104.4, 'cursed-104.4')).toBe('event:cooldown:104.4:cursed-104.4');
  });
});

describe('frequencyFromActiveKey', () => {
  it('round-trips keys built by activeKey', () => {
    expect(frequencyFromActiveKey(activeKey(97.3))).toBe(97.3);
    expect(frequencyFromActiveKey(activeKey(88))).toBe(88);
  });

  it('is matched by the SCAN pattern', () => {
    expect(activeKey(97.3).startsWith(ACTIVE_KEY_PATTERN.slice(0, -1))).toBe(true);
  });

  it.each([
    'event:active:97.30',
    'event:active:88',
    'event:active:',
    'event:active:abc',
    'event:cooldown:97.3:crowd',
    'radio:active:97.3',
  ])('rejects %s', (key) => {
    expect(frequencyFromActiveKey(key)).toBeNull();
  });
});

describe('parseCooldownKey', () => {
  it('round-trips keys built by cooldownKey, ruleIds with dots included', () => {
    expect(parseCooldownKey(cooldownKey(97.3, 'crowd'))).toEqual({
      frequency: 97.3,
      ruleId: 'crowd',
    });
    expect(parseCooldownKey(cooldownKey(104.4, 'cursed-104.4'))).toEqual({
      frequency: 104.4,
      ruleId: 'cursed-104.4',
    });
    expect(parseCooldownKey(cooldownKey(100, 'a:b'))).toEqual({ frequency: 100, ruleId: 'a:b' });
  });

  it('round-trips every rule id in the table', () => {
    for (const rule of ANOMALY_RULES) {
      expect(parseCooldownKey(cooldownKey(91.1, rule.id))).toEqual({
        frequency: 91.1,
        ruleId: rule.id,
      });
    }
  });

  it('is matched by the SCAN pattern', () => {
    expect(cooldownKey(97.3, 'crowd').startsWith(COOLDOWN_KEY_PATTERN.slice(0, -1))).toBe(true);
  });

  it.each([
    'event:cooldown:97.30:crowd',
    'event:cooldown:97:crowd',
    'event:cooldown:97.3',
    'event:cooldown:97.3:',
    'event:cooldown::crowd',
    'event:cooldown:abc:crowd',
    'event:active:97.3',
    'event:rumor:cooldown',
  ])('rejects %s', (key) => {
    expect(parseCooldownKey(key)).toBeNull();
  });
});

describe('parseTimeScale', () => {
  it.each([
    [undefined, 1],
    ['', 1],
    ['  ', 1],
    ['abc', 1],
    ['0', 1],
    ['-2', 1],
    ['Infinity', 1],
    ['0.1', 0.1],
    ['2', 2],
  ])('%p -> %p', (raw, expected) => {
    expect(parseTimeScale(raw)).toBe(expected);
  });
});

describe('scaleMs', () => {
  it('rounds to a positive integer', () => {
    expect(scaleMs(12_000, 1)).toBe(12_000);
    expect(scaleMs(12_000, 0.05)).toBe(600);
    expect(scaleMs(9_000, 0.0333)).toBe(300);
    expect(scaleMs(10, 0.01)).toBe(1);
  });
});
