/**
 * Five-field cron (minute hour day-of-month month day-of-week) for agent schedules:
 * numbers, `*`, lists, ranges and steps; day-of-week 0-7 with 0 and 7 both Sunday.
 * When both day fields are restricted, either may match, as in classic cron.
 */

const RANGES: Array<[number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

function field(spec: string, [min, max]: [number, number]): Set<number> | null {
  const values = new Set<number>();
  for (const part of spec.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) return null;
    let from = min;
    let to = max;
    if (range !== "*") {
      const [a, b] = range!.split("-");
      from = Number(a);
      to = b === undefined ? (stepText === undefined ? from : max) : Number(b);
    }
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < min || to > max || from > to) return null;
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

export type CronSpec = { minute: Set<number>; hour: Set<number>; dom: Set<number>; month: Set<number>; dow: Set<number>; domStar: boolean; dowStar: boolean };

export function parseCron(expression: string): CronSpec | null {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const sets = parts.map((part, index) => field(part, RANGES[index]!));
  if (sets.some((set) => set === null)) return null;
  const dow = sets[4]!;
  if (dow.has(7)) dow.add(0);
  return { minute: sets[0]!, hour: sets[1]!, dom: sets[2]!, month: sets[3]!, dow, domStar: parts[2] === "*", dowStar: parts[4] === "*" };
}

/** Wall-clock parts of `date` in `timeZone` (the host's own when null). */
function partsIn(date: Date, timeZone: string | null): { minute: number; hour: number; dom: number; month: number; dow: number } {
  if (!timeZone) return { minute: date.getMinutes(), hour: date.getHours(), dom: date.getDate(), month: date.getMonth() + 1, dow: date.getDay() };
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, hour12: false, minute: "numeric", hour: "numeric", day: "numeric", month: "numeric", weekday: "short",
  }).formatToParts(date).map((part) => [part.type, part.value]));
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return {
    minute: Number(parts["minute"]),
    hour: Number(parts["hour"]) % 24,
    dom: Number(parts["day"]),
    month: Number(parts["month"]),
    dow: weekdays.indexOf(String(parts["weekday"])),
  };
}

export function cronMatches(expression: string | CronSpec, date: Date, timeZone: string | null = null): boolean {
  const spec = typeof expression === "string" ? parseCron(expression) : expression;
  if (!spec) return false;
  const now = partsIn(date, timeZone);
  if (!spec.minute.has(now.minute) || !spec.hour.has(now.hour) || !spec.month.has(now.month)) return false;
  const domOk = spec.dom.has(now.dom);
  const dowOk = spec.dow.has(now.dow);
  if (spec.domStar && spec.dowStar) return true;
  if (spec.domStar) return dowOk;
  if (spec.dowStar) return domOk;
  return domOk || dowOk;
}
