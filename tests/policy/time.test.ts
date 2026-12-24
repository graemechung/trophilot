import { describe, expect, test } from "bun:test";
import {
  localInfo,
  matchesTimeWindow,
  shanghaiClock,
  type ShanghaiClock,
  type TimeWindow,
} from "../../src/policy/time";

const SHANGHAI = "Asia/Shanghai";
const NEW_YORK = "America/New_York";
const workdays = [1, 2, 3, 4, 5];
const pad = (n: number) => String(n).padStart(2, "0");
/** A synthetic instant, e.g. "2026-12-21T04:30:00Z". */
const instant = (iso: string) => new Date(iso);
/** A synthetic Shanghai wall-clock time, e.g. "2026-12-21T12:30:00" (UTC+8, no DST since 1991). */
const shanghai = (wall: string) => new Date(`${wall}+08:00`);
/** The phases a clock reports as active, in schedule order. */
const active = (clock: ShanghaiClock) =>
  (["prePeak", "peak", "afterPeak"] as const).filter((phase) => clock[phase]);
type Phase = ReturnType<typeof active>[number];

describe("localInfo", () => {
  test("converts an explicit instant by IANA zone into local date, time, ISO weekday and minute", () => {
    expect(localInfo(instant("2026-12-21T04:30:00Z"), SHANGHAI)).toEqual({
      date: "2026-12-21",
      time: "12:30",
      isoWeekday: 1,
      minutesOfDay: 750,
      timeZone: SHANGHAI,
    });
  });

  test("the second before local midnight belongs to the previous date and weekday", () => {
    expect(localInfo(instant("2026-12-20T15:59:59Z"), SHANGHAI)).toEqual({
      date: "2026-12-20",
      time: "23:59",
      isoWeekday: 7,
      minutesOfDay: 1439,
      timeZone: SHANGHAI,
    });
    expect(localInfo(instant("2026-12-20T16:00:00Z"), SHANGHAI)).toEqual({
      date: "2026-12-21",
      time: "00:00",
      isoWeekday: 1,
      minutesOfDay: 0,
      timeZone: SHANGHAI,
    });
  });

  test("one instant falls on different dates, weekdays and minutes across zones", () => {
    const now = instant("2026-01-01T00:30:00Z");
    const expected = [
      ["UTC", "2026-01-01", "00:30", 4, 30],
      ["Asia/Tokyo", "2026-01-01", "09:30", 4, 570],
      ["Asia/Kolkata", "2026-01-01", "06:00", 4, 360],
      ["Asia/Kathmandu", "2026-01-01", "06:15", 4, 375],
      ["Pacific/Kiritimati", "2026-01-01", "14:30", 4, 870],
      ["America/Los_Angeles", "2025-12-31", "16:30", 3, 990],
      ["Pacific/Pago_Pago", "2025-12-31", "13:30", 3, 810],
    ] as const;
    for (const [timeZone, date, time, isoWeekday, minutesOfDay] of expected) {
      expect(localInfo(now, timeZone)).toEqual({ date, time, isoWeekday, minutesOfDay, timeZone });
    }
  });

  test("ISO weekdays run Monday 1 through Sunday 7", () => {
    for (let i = 0; i < 7; i++) {
      const info = localInfo(instant(`2026-12-${21 + i}T04:00:00Z`), SHANGHAI);
      expect(info.isoWeekday).toBe((i % 7) + 1);
      expect(info.date).toBe(`2026-12-${21 + i}`);
    }
  });

  test("spring-forward gap: 01:59:59 jumps to 03:00:00, so that day has 23 hours", () => {
    expect(localInfo(instant("2026-03-08T06:59:59Z"), NEW_YORK)).toEqual({
      date: "2026-03-08",
      time: "01:59",
      isoWeekday: 7,
      minutesOfDay: 119,
      timeZone: NEW_YORK,
    });
    expect(localInfo(instant("2026-03-08T07:00:00Z"), NEW_YORK)).toMatchObject({
      time: "03:00",
      minutesOfDay: 180,
    });
    const minutes = new Set<number>();
    for (let t = Date.parse("2026-03-08T05:00:00Z"); t < Date.parse("2026-03-09T04:00:00Z"); t += 60_000) {
      minutes.add(localInfo(new Date(t), NEW_YORK).minutesOfDay);
    }
    expect(minutes.size).toBe(23 * 60);
    expect([...minutes].filter((m) => m >= 120 && m < 180)).toEqual([]);
  });

  test("fall-back repeat: 01:30 occurs twice and both instants share one local description", () => {
    const first = localInfo(instant("2026-11-01T05:30:00Z"), NEW_YORK);
    expect(first).toEqual({
      date: "2026-11-01",
      time: "01:30",
      isoWeekday: 7,
      minutesOfDay: 90,
      timeZone: NEW_YORK,
    });
    expect(localInfo(instant("2026-11-01T06:30:00Z"), NEW_YORK)).toEqual(first);
    let repeated = 0;
    let normal = 0;
    for (let t = Date.parse("2026-11-01T04:00:00Z"); t < Date.parse("2026-11-02T05:00:00Z"); t += 60_000) {
      const m = localInfo(new Date(t), NEW_YORK).minutesOfDay;
      if (m >= 60 && m < 120) repeated += 1;
      else if (m >= 120 && m < 180) normal += 1;
    }
    expect([repeated, normal]).toEqual([120, 60]);
  });

  test("CE years 1 to 9999 stay four digits with a real weekday", () => {
    expect(localInfo(instant("0001-01-01T00:00:00Z"), "UTC")).toEqual({
      date: "0001-01-01",
      time: "00:00",
      isoWeekday: 1,
      minutesOfDay: 0,
      timeZone: "UTC",
    });
    expect(localInfo(new Date(Date.UTC(999, 8, 1, 9, 5)), "UTC")).toEqual({
      date: "0999-09-01",
      time: "09:05",
      isoWeekday: 7,
      minutesOfDay: 545,
      timeZone: "UTC",
    });
    expect(localInfo(new Date(Date.UTC(9999, 11, 31, 23, 59, 59)), "UTC")).toEqual({
      date: "9999-12-31",
      time: "23:59",
      isoWeekday: 5,
      minutesOfDay: 1439,
      timeZone: "UTC",
    });
  });

  test("rejects BCE and post-9999 local years, judged on the local calendar", () => {
    const firstInstant = Date.parse("0001-01-01T00:00:00Z");
    expect(() => localInfo(new Date(firstInstant - 1), "UTC")).toThrow(RangeError);
    expect(() => localInfo(new Date(firstInstant + 7 * 3_600_000), "America/Los_Angeles")).toThrow(RangeError);
    expect(localInfo(new Date(firstInstant + 7 * 3_600_000), SHANGHAI).date).toBe("0001-01-01");
    const lastEvening = Date.UTC(9999, 11, 31, 16, 30);
    expect(() => localInfo(new Date(lastEvening), SHANGHAI)).toThrow(RangeError);
    expect(localInfo(new Date(lastEvening), "UTC").date).toBe("9999-12-31");
    expect(localInfo(new Date(Date.UTC(10000, 0, 1, 0, 30)), "America/Los_Angeles").date).toBe("9999-12-31");
    expect(() => localInfo(new Date(Date.UTC(10000, 0, 1, 0, 30)), "UTC")).toThrow(RangeError);
    expect(() => localInfo(new Date(8.64e15 + 1), "UTC")).toThrow(RangeError);
  });

  test("rejects invalid instants and zones instead of falling back to the host clock", () => {
    expect(() => localInfo(new Date("not a date"), SHANGHAI)).toThrow(RangeError);
    for (const zone of ["", "Mars/Olympus_Mons", "Asia/Shanghais"]) {
      expect(() => localInfo(instant("2026-12-21T04:30:00Z"), zone), zone).toThrow(RangeError);
    }
    expect(() => localInfo(instant("2026-12-21T04:30:00Z"), undefined as unknown as string)).toThrow(TypeError);
  });
});

describe("matchesTimeWindow", () => {
  const noon = { days: workdays, start: 12 * 60, end: 14 * 60 };

  test("compares local minutes: closed at the start, open at the end, to the second", () => {
    for (const [wall, expected] of [
      ["2026-12-21T11:59:59", false],
      ["2026-12-21T12:00:00", true],
      ["2026-12-21T13:59:59", true],
      ["2026-12-21T14:00:00", false],
    ] as const) {
      expect(matchesTimeWindow(shanghai(wall), SHANGHAI, noon), wall).toBe(expected);
    }
  });

  test("end 1440 reaches the last second of the day; end 0 is the next midnight", () => {
    const evening = { days: workdays, start: 18 * 60, end: 1440 };
    expect(matchesTimeWindow(shanghai("2026-12-21T23:59:59"), SHANGHAI, evening)).toBe(true);
    expect(matchesTimeWindow(shanghai("2026-12-22T00:00:00"), SHANGHAI, evening)).toBe(false);
    const wholeDay = { start: 0, end: 1440 };
    expect(matchesTimeWindow(shanghai("2026-12-26T00:00:00"), SHANGHAI, wholeDay)).toBe(true);
    expect(matchesTimeWindow(shanghai("2026-12-26T23:59:59"), SHANGHAI, wholeDay)).toBe(true);
    const untilMidnight = { start: 23 * 60, end: 0 };
    expect(matchesTimeWindow(shanghai("2026-12-21T23:30:00"), SHANGHAI, untilMidnight)).toBe(true);
    expect(matchesTimeWindow(shanghai("2026-12-22T00:00:00"), SHANGHAI, untilMidnight)).toBe(false);
  });

  test("ISO weekdays gate the window; without days every day qualifies", () => {
    // 2026-12-25 is a Friday, the 26th a Saturday, the 27th a Sunday and the 28th a Monday.
    for (const [day, expected] of [
      [25, true],
      [26, false],
      [27, false],
      [28, true],
    ] as const) {
      expect(matchesTimeWindow(shanghai(`2026-12-${day}T12:30:00`), SHANGHAI, noon), String(day)).toBe(expected);
    }
    expect(matchesTimeWindow(shanghai("2026-12-26T12:30:00"), SHANGHAI, { start: 720, end: 840 })).toBe(true);
    expect(matchesTimeWindow(shanghai("2026-12-26T15:30:00"), SHANGHAI, { start: 720, end: 840 })).toBe(false);
  });

  test("a window past midnight spans the tail of its start day and the head of the next", () => {
    const fridayNight = { days: [5], start: 23 * 60, end: 2 * 60 };
    for (const [wall, expected] of [
      ["2026-12-24T23:30:00", false],
      ["2026-12-25T22:59:59", false],
      ["2026-12-25T23:00:00", true],
      ["2026-12-25T23:59:59", true],
      ["2026-12-26T00:00:00", true],
      ["2026-12-26T01:59:59", true],
      ["2026-12-26T02:00:00", false],
      ["2026-12-26T23:30:00", false],
    ] as const) {
      expect(matchesTimeWindow(shanghai(wall), SHANGHAI, fridayNight), wall).toBe(expected);
    }
  });

  test("a Sunday night window crosses the ISO week into Monday's small hours", () => {
    const sundayNight = { days: [7], start: 23 * 60, end: 60 };
    expect(matchesTimeWindow(shanghai("2026-12-27T23:30:00"), SHANGHAI, sundayNight)).toBe(true);
    expect(matchesTimeWindow(shanghai("2026-12-28T00:59:59"), SHANGHAI, sundayNight)).toBe(true);
    expect(matchesTimeWindow(shanghai("2026-12-28T01:00:00"), SHANGHAI, sundayNight)).toBe(false);
    const workdayNights = { days: workdays, start: 23 * 60, end: 2 * 60 };
    expect(matchesTimeWindow(shanghai("2026-12-28T00:30:00"), SHANGHAI, workdayNights)).toBe(false);
    expect(matchesTimeWindow(shanghai("2026-12-26T01:30:00"), SHANGHAI, workdayNights)).toBe(true);
  });

  test("spring forward: the skipped hour never matches", () => {
    const two = { start: 2 * 60, end: 3 * 60 };
    expect(matchesTimeWindow(instant("2026-03-07T07:30:00Z"), NEW_YORK, two)).toBe(true);
    expect(matchesTimeWindow(instant("2026-03-08T06:59:59Z"), NEW_YORK, two)).toBe(false);
    expect(matchesTimeWindow(instant("2026-03-08T07:00:00Z"), NEW_YORK, two)).toBe(false);
  });

  test("fall back: the repeated hour matches at both of its instants", () => {
    const one = { start: 60, end: 2 * 60 };
    expect(matchesTimeWindow(instant("2026-11-01T04:59:59Z"), NEW_YORK, one)).toBe(false);
    expect(matchesTimeWindow(instant("2026-11-01T05:30:00Z"), NEW_YORK, one)).toBe(true);
    expect(matchesTimeWindow(instant("2026-11-01T06:30:00Z"), NEW_YORK, one)).toBe(true);
    expect(matchesTimeWindow(instant("2026-11-01T07:00:00Z"), NEW_YORK, one)).toBe(false);
  });

  test("a window over a DST night follows the wall clock", () => {
    const weekendNights = { days: [6, 7], start: 23 * 60, end: 3 * 60 };
    for (const [iso, expected] of [
      ["2026-03-08T04:00:00Z", true], // Saturday 23:00 EST
      ["2026-03-08T05:30:00Z", true], // Sunday 00:30 EST
      ["2026-03-08T06:59:59Z", true], // Sunday 01:59:59 EST
      ["2026-03-08T07:00:00Z", false], // Sunday 03:00 EDT
      ["2026-11-01T03:00:00Z", true], // Saturday 23:00 EDT
      ["2026-11-01T04:30:00Z", true], // Sunday 00:30 EDT
      ["2026-11-01T06:30:00Z", true], // Sunday 01:30 EST, the second time
      ["2026-11-01T07:00:00Z", true], // Sunday 02:00 EST
      ["2026-11-01T08:00:00Z", false], // Sunday 03:00 EST
    ] as const) {
      expect(matchesTimeWindow(instant(iso), NEW_YORK, weekendNights), iso).toBe(expected);
    }
  });

  test("rejects empty ranges, bad minutes, bad weekdays, bad instants and bad zones", () => {
    const now = shanghai("2026-12-21T12:30:00");
    const valid = { start: 720, end: 840 };
    const bad: unknown[] = [
      { ...valid, start: 840 },
      { start: 1440, end: 100 },
      { ...valid, end: 1441 },
      { ...valid, start: -1 },
      { ...valid, end: -1 },
      { ...valid, start: 720.5 },
      { ...valid, end: NaN },
      { ...valid, end: Infinity },
      { ...valid, start: "720" },
      { ...valid, end: undefined },
      { ...valid, days: [] },
      { ...valid, days: [0] },
      { ...valid, days: [8] },
      { ...valid, days: [1.5] },
      { ...valid, days: ["1"] },
      { ...valid, days: "Mon-Fri" },
      { ...valid, days: null },
    ];
    for (const window of bad) {
      expect(() => matchesTimeWindow(now, SHANGHAI, window as TimeWindow), JSON.stringify(window)).toThrow(
        RangeError,
      );
    }
    for (const window of [null, undefined, "12:00-14:00", 720]) {
      expect(() => matchesTimeWindow(now, SHANGHAI, window as unknown as TimeWindow)).toThrow(TypeError);
    }
    expect(() => matchesTimeWindow(new Date("not a date"), SHANGHAI, valid)).toThrow(RangeError);
    expect(() => matchesTimeWindow(new Date(Date.UTC(10000, 0, 5, 4)), SHANGHAI, valid)).toThrow(RangeError);
    expect(() => matchesTimeWindow(now, "Mars/Olympus_Mons", valid)).toThrow(RangeError);
  });
});

describe("shanghaiClock", () => {
  test("describes the Shanghai wall clock and its default weekday phases", () => {
    const now = shanghai("2026-12-21T12:30:00");
    expect(shanghaiClock(now)).toEqual({
      localDate: "2026-12-21",
      localTime: "12:30",
      minutesOfDay: 750,
      weekday: "Monday",
      weekdayIndex: 1,
      isWeekday: true,
      prePeak: true,
      peak: false,
      afterPeak: false,
    });
    expect(shanghaiClock(instant("2026-12-21T04:30:00Z"))).toEqual(shanghaiClock(now));
  });

  test("weekday phases switch at 12:00, 14:00 and 18:00 and last until midnight", () => {
    const table: [wall: string, expected: Phase[]][] = [
      ["2026-12-21T00:00:00", []],
      ["2026-12-21T11:59:59", []],
      ["2026-12-21T12:00:00", ["prePeak"]],
      ["2026-12-21T13:59:59", ["prePeak"]],
      ["2026-12-21T14:00:00", ["peak"]],
      ["2026-12-21T17:59:59", ["peak"]],
      ["2026-12-21T18:00:00", ["afterPeak"]],
      ["2026-12-21T23:59:59", ["afterPeak"]],
      ["2026-12-22T00:00:00", []],
    ];
    for (const [wall, expected] of table) {
      expect(active(shanghaiClock(shanghai(wall))), wall).toEqual(expected);
    }
  });

  test("weekends are closed; weekdays are named in English with Sunday as index 0", () => {
    const names = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;
    for (let i = 0; i < 7; i++) {
      const clock = shanghaiClock(shanghai(`2026-12-${21 + i}T12:30:00`));
      expect(clock.weekday, names[i]).toBe(names[i]);
      expect(clock.weekdayIndex, names[i]).toBe((i + 1) % 7);
      expect(clock.isWeekday, names[i]).toBe(i < 5);
      expect(active(clock), names[i]).toEqual(i < 5 ? ["prePeak"] : []);
    }
    for (const wall of [
      "2026-12-26T12:30:00",
      "2026-12-26T15:00:00",
      "2026-12-27T02:00:00",
      "2026-12-27T20:00:00",
      "2026-12-27T23:59:59",
    ]) {
      expect(active(shanghaiClock(shanghai(wall))), wall).toEqual([]);
    }
  });

  test("agrees with a fixed UTC+8 oracle across a whole week", () => {
    const start = Date.parse("2026-12-21T00:00:00+08:00");
    for (let t = start, i = 0; t < start + 7 * 86_400_000; t += 15 * 60_000, i++) {
      const clock = shanghaiClock(new Date(t));
      const shifted = new Date(t + 8 * 3_600_000);
      const day = shifted.getUTCDay();
      const hour = shifted.getUTCHours();
      const minute = shifted.getUTCMinutes();
      const expected: Phase[] =
        day === 0 || day === 6 ? [] : hour < 12 ? [] : hour < 14 ? ["prePeak"] : hour < 18 ? ["peak"] : ["afterPeak"];
      expect(active(clock), String(i)).toEqual(expected);
      expect(clock, String(i)).toMatchObject({
        localDate: shifted.toISOString().slice(0, 10),
        localTime: `${pad(hour)}:${pad(minute)}`,
        minutesOfDay: hour * 60 + minute,
        weekdayIndex: day,
      });
    }
  });

  test("rejects invalid instants and out-of-range years", () => {
    expect(() => shanghaiClock(new Date("not a date"))).toThrow(RangeError);
    expect(() => shanghaiClock(new Date(Date.UTC(10000, 0, 5, 4)))).toThrow(RangeError);
  });
});
