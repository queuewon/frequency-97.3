import { frequencyRoom, isFrequencyRoom } from './rooms';

describe('frequencyRoom', () => {
  it('formats a frequency with one decimal place', () => {
    expect(frequencyRoom(97.3)).toBe('freq:97.3');
    expect(frequencyRoom(100)).toBe('freq:100.0');
    expect(frequencyRoom(87.5)).toBe('freq:87.5');
  });

  it('absorbs floating point noise', () => {
    expect(frequencyRoom(97.1 + 0.2)).toBe('freq:97.3');
  });
});

describe('isFrequencyRoom', () => {
  it('matches only frequency rooms', () => {
    expect(isFrequencyRoom(frequencyRoom(97.3))).toBe(true);
    expect(isFrequencyRoom('socket-1')).toBe(false);
  });
});
