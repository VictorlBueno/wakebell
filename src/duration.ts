import { invalid } from "./errors.ts";

const UNITS = { w: 604_800_000, d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 } as const;
const SHAPE = /^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/;
const LONGEST = 5 * 366 * UNITS.d;

/** `"1h30m"` in milliseconds. */
export function parseDuration(value: unknown, field: string): number {
  const found = typeof value === "string" && value !== "" ? SHAPE.exec(value.trim()) : null;
  if (!found) return invalid(field, 'write a duration such as "30s", "10m", "1h30m" or "2d"');
  const ms = Object.values(UNITS).reduce((sum, unit, i) => sum + Number(found[i + 1] ?? 0) * unit, 0);
  if (ms < 1_000) return invalid(field, "must be at least 1s");
  if (ms > LONGEST) return invalid(field, "must be at most five years");
  return ms;
}

export function formatDuration(ms: number): string {
  let rest = ms;
  let text = "";
  for (const [name, unit] of Object.entries(UNITS)) {
    const count = Math.floor(rest / unit);
    if (count > 0) text += `${count}${name}`;
    rest -= count * unit;
  }
  return text;
}
