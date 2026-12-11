/** All durations are integer milliseconds; accounting periods use Asia/Shanghai. */
const DAY = 86_400_000;
const SHANGHAI_OFFSET = 8 * 3_600_000;

export interface CapacitySlice {
  day: string;
  week: string;
  milliseconds: number;
}

/** Split an interval at local midnight so limits are enforced across day/week boundaries. */
export function splitInstrumentInterval(start: number, end: number): CapacitySlice[] {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) {
    throw new Error("invalid_time_range");
  }
  const slices: CapacitySlice[] = [];
  for (let cursor = start; cursor < end;) {
    const local = cursor + SHANGHAI_OFFSET;
    const nextMidnight = (Math.floor(local / DAY) + 1) * DAY - SHANGHAI_OFFSET;
    const until = Math.min(end, nextMidnight);
    const date = new Date(local);
    const weekday = (date.getUTCDay() + 6) % 7;
    const monday = new Date(Math.floor(local / DAY) * DAY - weekday * DAY);
    slices.push({ day: date.toISOString().slice(0, 10), week: monday.toISOString().slice(0, 10), milliseconds: until - cursor });
    cursor = until;
  }
  return slices;
}

/** Return false if adding an interval exceeds either cap in any affected period. */
export function fitsTechnicianCapacity(existing: CapacitySlice[], requested: CapacitySlice[]): boolean {
  const daily = new Map<string, number>();
  const weekly = new Map<string, number>();
  for (const slice of [...existing, ...requested]) {
    daily.set(slice.day, (daily.get(slice.day) || 0) + slice.milliseconds);
    weekly.set(slice.week, (weekly.get(slice.week) || 0) + slice.milliseconds);
  }
  return [...daily.values()].every(value => value <= 8 * 3_600_000)
    && [...weekly.values()].every(value => value <= 40 * 3_600_000);
}

/** Weekday capacity allocated to each student, split deterministically without rounding loss. */
export function monthlyCoinAllocation(year: number, month: number, technicianCount: number, studentIds: string[]): Record<string, number> {
  if (!Number.isInteger(year) || year < 1970 || year > 9999 || !Number.isInteger(month) || month < 1 || month > 12 || !Number.isSafeInteger(technicianCount) || technicianCount < 0) throw new Error("invalid_allocation");
  const students = [...new Set(studentIds)].sort();
  if (!students.length) return {};
  let weekdays = 0;
  for (let date = 1; date <= new Date(Date.UTC(year, month, 0)).getUTCDate(); date++) {
    const day = new Date(Date.UTC(year, month - 1, date)).getUTCDay();
    if (day !== 0 && day !== 6) weekdays++;
  }
  const pool = weekdays * 8 * 3_600_000 * technicianCount / 2;
  if (!Number.isSafeInteger(pool)) throw new Error("invalid_allocation");
  const each = Math.floor(pool / students.length);
  const remainder = pool % students.length;
  return Object.fromEntries(students.map((id, index) => [id, each + (index < remainder ? 1 : 0)]));
}
