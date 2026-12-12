const DURATION_PATTERN =
  /^(\d+)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks)$/i;

const UNIT_TO_MS: Record<string, number> = {
  ms: 1,
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  m: 60 * 1000,
  min: 60 * 1000,
  mins: 60 * 1000,
  minute: 60 * 1000,
  minutes: 60 * 1000,
  h: 60 * 60 * 1000,
  hr: 60 * 60 * 1000,
  hrs: 60 * 60 * 1000,
  hour: 60 * 60 * 1000,
  hours: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  day: 24 * 60 * 60 * 1000,
  days: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
  wk: 7 * 24 * 60 * 60 * 1000,
  wks: 7 * 24 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000,
  weeks: 7 * 24 * 60 * 60 * 1000,
};

/**
 * Parses a positive duration string (compatible with `jsonwebtoken` / `ms`) into milliseconds.
 * Returns `null` if invalid or non-positive.
 */
export function parseDurationToMs(input: string): number | null {
  const match = DURATION_PATTERN.exec(input.trim());
  if (!match) {
    return null;
  }

  const amount = Number.parseInt(match[1] ?? '', 10);
  const unit = (match[2] ?? '').toLowerCase();
  const multiplier = UNIT_TO_MS[unit];

  if (!Number.isFinite(amount) || amount <= 0 || multiplier === undefined) {
    return null;
  }

  const totalMs = amount * multiplier;
  return Number.isSafeInteger(totalMs) ? totalMs : null;
}
