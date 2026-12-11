import { positiveIntFromEnv } from './env';

describe('positiveIntFromEnv', () => {
  it.each([
    ['1500', 1500],
    [' 750 ', 750],
    ['1', 1],
  ])('reads %p as %p', (raw, expected) => {
    expect(positiveIntFromEnv(raw, 2000)).toBe(expected);
  });

  it.each([[undefined], [''], ['  '], ['0'], ['-5'], ['1.5'], ['abc'], ['1e400'], ['Infinity']])(
    'falls back to the default for %p',
    (raw) => {
      expect(positiveIntFromEnv(raw, 2000)).toBe(2000);
    },
  );
});
