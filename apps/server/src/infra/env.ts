// Reads a positive integer (e.g. a timeout in ms) from an environment value.
// Missing, empty, non-integer, zero or negative values fall back to the default
// so a typo cannot turn a timeout off or make it negative.
export function positiveIntFromEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
