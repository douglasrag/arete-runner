/**
 * schedule.ts — pipeline run schedule model, shared by the UI dropdown and the
 * GitHub Actions runner. Stored as JSON in configValues["__schedule"].
 *
 * Timezone handling is done in WALL-CLOCK terms: we read the current time in the
 * schedule's IANA timezone and compare against the configured local time. The
 * scheduler runs roughly hourly (GitHub Actions cron), so minute-precision is
 * plenty. We never do absolute UTC-offset math — instead each schedule produces
 * an "occurrence key" (a stable string for the slot that should have fired);
 * a run is due when the current occurrence key differs from the last one fired.
 */

export type ScheduleFrequency = "off" | "hourly" | "daily" | "weekly";

export interface Schedule {
  frequency: ScheduleFrequency;
  /** "HH:MM" 24h local time — used by daily/weekly. */
  time: string;
  /** 0=Sun … 6=Sat — used by weekly. */
  weekday: number;
  /** IANA timezone, e.g. "America/New_York". */
  tz: string;
}

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** A cadence the architect inferred, WITHOUT a timezone — the client fills tz
 *  from the user's browser when turning it into a full Schedule. */
export interface SuggestedSchedule {
  frequency: Extract<ScheduleFrequency, "hourly" | "daily" | "weekly">;
  time?: string;
  weekday?: number;
}

/** Validate a loose suggestion (e.g. from the architect). Returns null for
 *  "off"/invalid input so a non-recurring request produces no suggestion. */
export function coerceSuggested(obj: unknown): SuggestedSchedule | null {
  if (!obj || typeof obj !== "object") return null;
  const o = obj as Record<string, unknown>;
  if (o.frequency !== "hourly" && o.frequency !== "daily" && o.frequency !== "weekly") return null;
  return {
    frequency: o.frequency,
    time: typeof o.time === "string" && /^\d{1,2}:\d{2}$/.test(o.time) ? o.time : undefined,
    weekday: typeof o.weekday === "number" && o.weekday >= 0 && o.weekday <= 6 ? o.weekday : undefined,
  };
}

/** Expand a suggestion into a full Schedule, defaulting tz to the local zone. */
export function suggestedToSchedule(s: SuggestedSchedule): Schedule {
  const base = defaultSchedule();
  return { frequency: s.frequency, time: s.time ?? base.time, weekday: s.weekday ?? base.weekday, tz: base.tz };
}

export function defaultSchedule(): Schedule {
  const tz = (() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
  })();
  return { frequency: "off", time: "08:00", weekday: 1, tz };
}

export function parseSchedule(raw: string | undefined | null): Schedule {
  const base = defaultSchedule();
  if (!raw) return base;
  try {
    const p = JSON.parse(raw) as Partial<Schedule>;
    return {
      frequency: (["off", "hourly", "daily", "weekly"] as const).includes(p.frequency as ScheduleFrequency)
        ? (p.frequency as ScheduleFrequency)
        : base.frequency,
      time: typeof p.time === "string" && /^\d{1,2}:\d{2}$/.test(p.time) ? p.time : base.time,
      weekday: typeof p.weekday === "number" && p.weekday >= 0 && p.weekday <= 6 ? p.weekday : base.weekday,
      tz: typeof p.tz === "string" && p.tz.trim() ? p.tz : base.tz,
    };
  } catch {
    return base;
  }
}

export function serializeSchedule(s: Schedule): string {
  return JSON.stringify(s);
}

export function describeSchedule(s: Schedule): string {
  if (s.frequency === "off") return "Not scheduled";
  if (s.frequency === "hourly") return `Every hour (${s.tz})`;
  if (s.frequency === "daily") return `Every day at ${s.time} (${s.tz})`;
  return `Every ${WEEKDAYS[s.weekday]} at ${s.time} (${s.tz})`;
}

// ── Due-check primitives (used by the scheduler) ──────────────────────────────

interface ZonedParts { y: number; m: number; d: number; H: number; M: number; weekday: number; }

/** Current wall-clock parts of `date` in `tz`. */
function zonedParts(date: Date, tz: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", weekday: "short", hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  let hour = parseInt(parts.hour, 10);
  if (hour === 24) hour = 0; // some environments render midnight as "24"
  return {
    y: parseInt(parts.year, 10),
    m: parseInt(parts.month, 10),
    d: parseInt(parts.day, 10),
    H: hour,
    M: parseInt(parts.minute, 10),
    weekday: wdMap[parts.weekday] ?? 0,
  };
}

function parseHM(time: string): { h: number; m: number } {
  const [h, m] = time.split(":").map((x) => parseInt(x, 10));
  return { h: h || 0, m: m || 0 };
}

/**
 * Stable key for the schedule slot that should have most recently fired at/before
 * `now`. Returns null when frequency is "off". Computed entirely in wall-clock
 * (treated as UTC for arithmetic), which is consistent for comparison/subtraction.
 */
export function occurrenceKey(s: Schedule, now: Date): string | null {
  if (s.frequency === "off") return null;
  const z = zonedParts(now, s.tz);
  const wall = Date.UTC(z.y, z.m - 1, z.d, z.H, z.M);
  const DAY = 86400000;

  if (s.frequency === "hourly") {
    return new Date(Date.UTC(z.y, z.m - 1, z.d, z.H, 0)).toISOString();
  }

  const { h, m } = parseHM(s.time);

  if (s.frequency === "daily") {
    const todaySlot = Date.UTC(z.y, z.m - 1, z.d, h, m);
    const occ = wall >= todaySlot ? todaySlot : todaySlot - DAY;
    return new Date(occ).toISOString();
  }

  // weekly
  const dayDiff = (z.weekday - s.weekday + 7) % 7;
  let occ = Date.UTC(z.y, z.m - 1, z.d, h, m) - dayDiff * DAY;
  if (occ > wall) occ -= 7 * DAY; // today is the weekday but the time hasn't arrived yet
  return new Date(occ).toISOString();
}

/** A run is due when the current occurrence key differs from the last one fired. */
export function isDue(s: Schedule, now: Date, lastFiredKey?: string | null): boolean {
  const key = occurrenceKey(s, now);
  if (!key) return false;
  return key !== lastFiredKey;
}
