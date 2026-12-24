/**
 * Wall-clock facts for scheduling policy. Everything is derived from an explicit
 * instant and an IANA zone; nothing is cached or read from the host.
 */

export interface LocalInfo {
  /** Local calendar date, YYYY-MM-DD. */
  date: string;
  /** Local wall-clock time, HH:MM. */
  time: string;
  /** ISO weekday, 1 = Monday through 7 = Sunday. */
  isoWeekday: number;
  /** Minutes since local midnight, 0–1439. */
  minutesOfDay: number;
  /** The IANA zone the facts were derived in. */
  timeZone: string;
}

/**
 * A window on the local wall clock; minutes are relative to local midnight and
 * judged to the minute. A local minute that a DST transition skips never
 * matches, and a repeated local minute matches at both of its instants.
 */
export interface TimeWindow {
  /** ISO weekdays on which the window starts; every day when omitted. */
  days?: readonly number[];
  /** First minute of the window, 0–1439. */
  start: number;
  /**
   * Exclusive end, 0–1440. Below `start`, the window crosses midnight and
   * belongs to its start day, also when that day is the last listed one
   * (a Sunday-night window ends on Monday without Monday being listed).
   */
  end: number;
}

/** The default Shanghai schedule on the local wall clock. */
export interface ShanghaiClock {
  localDate: string;
  localTime: string;
  minutesOfDay: number;
  /** 0 = Sunday through 6 = Saturday. */
  weekdayIndex: number;
  weekday: (typeof WEEKDAY_NAMES)[number];
  /** Monday through Friday. */
  isWeekday: boolean;
  /** Weekdays from 12:00 to 14:00. */
  prePeak: boolean;
  /** Weekdays from 14:00 to 18:00. */
  peak: boolean;
  /** Weekdays from 18:00 to the end of the day. */
  afterPeak: boolean;
}

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const EVERY_DAY: readonly number[] = [1, 2, 3, 4, 5, 6, 7];
const WORKDAYS: readonly number[] = [1, 2, 3, 4, 5];
const MINUTES_PER_DAY = 1440;

/** Derive local wall-clock facts from an instant; rejects invalid instants and zones. */
export function localInfo(now: Date, timeZone: string): LocalInfo {
  if (!Number.isFinite(now.getTime())) throw new RangeError("time: now is not a valid instant");
  // Undefined would make Intl fall back to the host zone instead of rejecting.
  if (typeof timeZone !== "string") throw new TypeError("time: timeZone must be an IANA zone name");
  const parts: Record<string, string> = {};
  for (const { type, value } of new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    era: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(now)) {
    parts[type] = value;
  }
  // Intl prints BCE years unsigned (1 BC as "1"), so only the era tells CE from BCE.
  if (parts.era !== "AD" || Number(parts.year) > 9999) {
    throw new RangeError("time: local year must be within CE 1 to 9999");
  }
  const year = parts.year.padStart(4, "0");
  const date = `${year}-${parts.month}-${parts.day}`;
  const weekdayIndex = new Date(`${date}T00:00:00Z`).getUTCDay();
  return {
    date,
    time: `${parts.hour}:${parts.minute}`,
    isoWeekday: weekdayIndex === 0 ? 7 : weekdayIndex,
    minutesOfDay: Number(parts.hour) * 60 + Number(parts.minute),
    timeZone,
  };
}

/** True when the local minute lies in the window: closed at `start`, open at `end`. */
export function matchesTimeWindow(now: Date, timeZone: string, window: TimeWindow): boolean {
  checkWindow(window);
  return withinWindow(localInfo(now, timeZone), window);
}

function checkWindow(window: TimeWindow): void {
  if (typeof window !== "object" || window === null) throw new TypeError("time: window must be an object");
  const { start, end, days } = window;
  const isMinute = (value: number, max: number) => Number.isInteger(value) && value >= 0 && value <= max;
  if (!isMinute(start, MINUTES_PER_DAY - 1)) throw new RangeError("time: start must be whole minutes from 0 to 1439");
  if (!isMinute(end, MINUTES_PER_DAY)) throw new RangeError("time: end must be whole minutes from 0 to 1440");
  if (start === end) throw new RangeError("time: start and end must differ");
  if (days === undefined) return;
  if (!Array.isArray(days) || days.length === 0) throw new RangeError("time: days must list ISO weekdays");
  for (const day of days) {
    if (!Number.isInteger(day) || day < 1 || day > 7) throw new RangeError(`time: ${String(day)} is not an ISO weekday`);
  }
}

function withinWindow(local: LocalInfo, window: TimeWindow): boolean {
  const { start, end, days } = window;
  const minute = local.minutesOfDay;
  const starts = (isoWeekday: number) => (days ?? EVERY_DAY).includes(isoWeekday);
  if (start < end) return minute >= start && minute < end && starts(local.isoWeekday);
  // Past midnight: the tail of the start day, then the head of the next day; both belong to the start day.
  if (minute >= start) return starts(local.isoWeekday);
  return minute < end && starts(local.isoWeekday === 1 ? 7 : local.isoWeekday - 1);
}

/**
 * Default Shanghai schedule: weekdays prepare from 12:00, protect from 14:00, stay
 * after-peak from 18:00 until midnight; weekends are closed.
 */
export function shanghaiClock(now: Date): ShanghaiClock {
  const local = localInfo(now, "Asia/Shanghai");
  const weekdayIndex = local.isoWeekday % 7;
  const phase = (start: number, end: number) => withinWindow(local, { days: WORKDAYS, start, end });
  return {
    localDate: local.date,
    localTime: local.time,
    minutesOfDay: local.minutesOfDay,
    weekdayIndex,
    weekday: WEEKDAY_NAMES[weekdayIndex],
    isWeekday: local.isoWeekday <= 5,
    prePeak: phase(12 * 60, 14 * 60),
    peak: phase(14 * 60, 18 * 60),
    afterPeak: phase(18 * 60, MINUTES_PER_DAY),
  };
}
