/**
 * Which trip to follow, chosen the way a rider looks for one: where it goes,
 * on which day, at about what time.
 *
 * A trunk route runs thousands of trips a week, and a feed that splits its
 * service by weekday repeats every departure once per day. Listing them by id,
 * or even by time, is a wall of near-identical rows; narrowed to one direction
 * and one day, and cut into parts of the day, the same trips are a timetable.
 */

import type { Filter, ViewerSource } from "../../sources/types";
import { clock, gtfsSeconds } from "../../trips";

/** One of the route's trips. */
export interface TripChoice {
  tripId: string;
  /** Its first departure, in seconds after midnight of the service day; null when unknown. */
  start: number | null;
  direction: string;
  headsign: string;
  service: string;
  /** The weekdays its service runs, Monday first, from calendar.txt; null when it has no row there. */
  runs: boolean[] | null;
}

export interface Direction {
  key: string;
  label: string;
  trips: TripChoice[];
}

/** A day chip, and which trips run on it. */
export interface DayOption {
  key: string;
  label: string;
  title: string;
  runs: (trip: TripChoice) => boolean;
}

/** A date the feed covers, with the services active on it, as the calendar endpoint lists it. */
export interface ServiceDay {
  service_date: string;
  services: string[];
}

export interface Period {
  label: string;
  /** "06:00-09:00", for the section heading. */
  range: string;
  trips: { trip: TripChoice; time: string; note: string }[];
}

export const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const CALENDAR_DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

/** Parts of a service day, by first departure. GTFS runs past 24:00 for the night after. */
const PERIODS: { label: string; from: number; to: number }[] = [
  { label: "Early morning", from: 0, to: 6 },
  { label: "Morning", from: 6, to: 9 },
  { label: "Midday", from: 9, to: 15 },
  { label: "Afternoon", from: 15, to: 19 },
  { label: "Evening", from: 19, to: 24 },
  { label: "After midnight", from: 24, to: Infinity },
];

// Hours and minutes, past 99 hours too.
const hhmm = (seconds: number) => clock(seconds).replace(/:\d\d$/, "");

const most = (values: string[]): string => {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
};

const byStart = (a: TripChoice, b: TripChoice) =>
  (a.start ?? Infinity) - (b.start ?? Infinity) || a.tripId.localeCompare(b.tripId, "en", { numeric: true });

/**
 * One entry per direction, named by where its trips usually go. The
 * direction_id is shown only where the trips state no headsign, or where two
 * directions go to one place, as a loop's do.
 */
export function directions(trips: TripChoice[]): Direction[] {
  const groups = new Map<string, TripChoice[]>();
  for (const trip of trips) {
    const group = groups.get(trip.direction);
    if (group) group.push(trip);
    else groups.set(trip.direction, [trip]);
  }
  const keys = [...groups.keys()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b, "en", { numeric: true })));
  const usual = new Map(keys.map((key) => [key, most(groups.get(key)!.map((trip) => trip.headsign).filter(Boolean))]));
  const shared = new Map<string, number>();
  for (const headsign of usual.values()) if (headsign) shared.set(headsign, (shared.get(headsign) ?? 0) + 1);
  return keys.map((key) => {
    const headsign = usual.get(key)!;
    const label = !headsign
      ? key === ""
        ? "All trips"
        : `Direction ${key}`
      : (shared.get(headsign) ?? 0) > 1 && key !== ""
        ? `To ${headsign} (${key})`
        : `To ${headsign}`;
    return { key, label, trips: groups.get(key)!.sort(byStart) };
  });
}

const isoDate = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** Days to choose from at once: a week, so each weekday appears once. */
const DAY_CHIPS = 7;

/**
 * The day chips. Where the feed's dates are known they are real dates, a week
 * from the viewer's date - or today, or the feed's first day - because a
 * weekday alone cannot tell apart services a feed splits by date: one service
 * per Thursday, each running on a single one. A source that cannot list its
 * dates gets weekdays from calendar.txt instead.
 */
export function dayOptions(
  trips: TripChoice[],
  calendar: ServiceDay[],
  selected: string | null,
  today = new Date(),
  picked: TripChoice | null = null,
): DayOption[] {
  if (calendar.length) {
    const services = new Set(trips.map((trip) => trip.service));
    const running = calendar.filter((day) => day.services.some((service) => services.has(service)));
    let anchor = selected ?? isoDate(today);
    // A trip asked for by the timetable is on one of the chips: the week
    // starts on its first day from the anchor, or its last before it.
    if (picked) {
      const days = running.filter((day) => day.services.includes(picked.service)).map((day) => day.service_date);
      const shown = running.filter((day) => day.service_date >= anchor).slice(0, DAY_CHIPS).map((day) => day.service_date);
      if (days.length && !days.some((day) => shown.includes(day))) anchor = days.find((day) => day >= anchor) ?? days[days.length - 1];
    }
    let from = running.findIndex((day) => day.service_date >= anchor);
    if (from < 0) from = running.length - DAY_CHIPS;
    from = Math.max(0, Math.min(from, running.length - DAY_CHIPS));
    return running.slice(from, from + DAY_CHIPS).map((day) => {
      const active = new Set(day.services);
      const [year, month, date] = day.service_date.split("-").map(Number);
      const weekday = (new Date(year, month - 1, date).getDay() + 6) % 7;
      return {
        key: day.service_date,
        label: `${DAY_NAMES[weekday]} ${date}`,
        title: day.service_date,
        runs: (trip) => active.has(trip.service),
      };
    });
  }
  const options: DayOption[] = [0, 1, 2, 3, 4, 5, 6]
    .filter((day) => trips.some((trip) => trip.runs?.[day]))
    .map((day) => ({ key: String(day), label: DAY_NAMES[day], title: `Every ${DAY_NAMES[day]}`, runs: (trip) => Boolean(trip.runs?.[day]) }));
  if (trips.some((trip) => !trip.runs)) {
    options.push({ key: "dates", label: "Other", title: "Services calendar.txt gives no weekdays", runs: (trip) => !trip.runs });
  }
  return options;
}

/** The chip to open on: the viewer's date, else today's, else the first. */
export function defaultDay(options: DayOption[], selected: string | null, today = new Date()): DayOption | null {
  // The viewer's date, as its weekday, where the chips are weekdays.
  const iso = selected?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const day = iso ? new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])) : today;
  const weekday = String((day.getDay() + 6) % 7);
  return (
    options.find((option) => option.key === selected) ??
    options.find((option) => option.key === isoDate(today) || option.key === weekday) ??
    options[0] ??
    null
  );
}

/**
 * A direction's trips on one day, by part of the day. A trip's note says what
 * tells it apart: a headsign other than the direction's usual one - a short
 * working - and its service_id where another trip leaves at the same time on
 * the same day, as two overlapping service periods do.
 */
export function periods(direction: Direction, day: DayOption): Period[] {
  const trips = direction.trips.filter(day.runs);
  const usual = most(trips.map((trip) => trip.headsign).filter(Boolean));
  const sameTime = new Map<number, number>();
  for (const trip of trips) if (trip.start !== null) sameTime.set(trip.start, (sameTime.get(trip.start) ?? 0) + 1);
  const entry = (trip: TripChoice) => ({
    trip,
    time: trip.start === null ? trip.tripId : hhmm(trip.start),
    note: [
      trip.headsign && trip.headsign !== usual ? `to ${trip.headsign}` : "",
      trip.start !== null && (sameTime.get(trip.start) ?? 0) > 1 ? trip.service : "",
    ]
      .filter(Boolean)
      .join(", "),
  });

  const result: Period[] = PERIODS.map((period) => ({
    label: period.label,
    range: Number.isFinite(period.to) ? `${hhmm(period.from * 3600)}-${hhmm(period.to * 3600)}` : `from ${hhmm(period.from * 3600)}`,
    trips: trips
      .filter((trip) => trip.start !== null && trip.start >= period.from * 3600 && trip.start < period.to * 3600)
      .map(entry),
  }));
  const untimed = trips.filter((trip) => trip.start === null);
  if (untimed.length) result.push({ label: "Time unknown", range: "", trips: untimed.map(entry) });
  return result.filter((period) => period.trips.length);
}

// --------------------------------------------------------------- reading

/** Trips read for the picker; a trunk route's whole week is a few thousand. */
export const TRIP_CHOICES = 5000;
/** Stop time rows read for trips that do not start at stop_sequence 0 or 1. */
const START_ROWS = 20_000;
/** Ids asked for in one query: at most two rows each, inside one page. */
const START_BATCH = 250;
/** Queries in flight at once. */
const PARALLEL = 4;
/** A server answers at most this many rows at a time. */
const PAGE = 500;

export interface RouteTrips {
  trips: TripChoice[];
  /** The route has more than `TRIP_CHOICES` trips, and only that many were read. */
  truncated: boolean;
}

/**
 * The route's trips with their first departures and weekdays. `isCurrent`
 * is asked between queries: a picker closed or moved to another route stops
 * reading rather than scanning on for nobody.
 */
export async function routeTrips(source: ViewerSource, routeId: string, isCurrent: () => boolean = () => true): Promise<RouteTrips> {
  // One query where the source has it: a page-by-page read of stop_times is
  // several passes over it, seconds on a large feed read over the network.
  const read = source.routeTripStarts ? await source.routeTripStarts(routeId, TRIP_CHOICES).catch(() => null) : null;
  if (read) {
    const trips = read.trips
      .map((trip) => ({
        tripId: (trip.trip_id ?? "").trim(),
        direction: (trip.direction_id ?? "").trim(),
        headsign: (trip.trip_headsign ?? "").trim(),
        service: (trip.service_id ?? "").trim(),
        start: trip.start,
      }))
      .filter((trip) => trip.tripId);
    const weekdays = await serviceWeekdays(source, [...new Set(trips.map((trip) => trip.service).filter(Boolean))], isCurrent);
    return { trips: trips.map((trip) => ({ ...trip, runs: weekdays.get(trip.service) ?? null })), truncated: read.truncated };
  }
  let columns: string[] = [];
  const rows: (string | null)[][] = [];
  let truncated = false;
  for (let page = 1; isCurrent(); page += 1) {
    const read = await source.query("trips", [{ column: "route_id", op: "eq", value: routeId }], page, PAGE).catch(() => null);
    if (!read) break;
    columns = read.columns;
    rows.push(...read.rows);
    if (read.rows.length < PAGE) break;
    if (rows.length >= TRIP_CHOICES) {
      truncated = true;
      break;
    }
  }
  const at = (column: string) => columns.indexOf(column);
  const cell = (row: (string | null)[], column: string) => (at(column) >= 0 ? (row[at(column)] ?? "").trim() : "");
  const trips = rows
    .slice(0, TRIP_CHOICES)
    .map((row) => ({
      tripId: cell(row, "trip_id"),
      direction: cell(row, "direction_id"),
      headsign: cell(row, "trip_headsign"),
      service: cell(row, "service_id"),
    }))
    .filter((trip) => trip.tripId);
  const [starts, weekdays] = await Promise.all([
    firstDepartures(source, trips.map((trip) => trip.tripId), isCurrent),
    serviceWeekdays(source, [...new Set(trips.map((trip) => trip.service).filter(Boolean))], isCurrent),
  ]);
  return {
    trips: trips.map((trip) => ({ ...trip, start: starts.get(trip.tripId) ?? null, runs: weekdays.get(trip.service) ?? null })),
    truncated,
  };
}

/**
 * Ids as `in` filters, `size` at a time. An id holding a comma cannot go in
 * an `in` list, which is comma-separated, so it is asked for alone with `eq`.
 */
function idFilters(column: string, ids: string[], size: number): Filter[] {
  const plain = ids.filter((id) => !id.includes(","));
  const filters: Filter[] = [];
  for (let at = 0; at < plain.length; at += size) {
    filters.push({ column, op: "in", value: plain.slice(at, at + size).join(",") });
  }
  for (const id of ids) if (id.includes(",")) filters.push({ column, op: "eq", value: id });
  return filters;
}

/** Run `work` over `items`, `PARALLEL` at a time. */
async function inParallel<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await work(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker));
}

/**
 * Each trip's earliest call, from stop_times.txt.
 *
 * First the calls numbered 0 or 1, where nearly every feed starts a trip: one
 * or two rows per trip rather than all of them. A trip numbered otherwise is
 * read in full, as far as `START_ROWS` rows reach.
 */
async function firstDepartures(source: ViewerSource, tripIds: string[], isCurrent: () => boolean): Promise<Map<string, number>> {
  const starts = new Map<string, number>();
  const first: Filter = { column: "stop_sequence", op: "in", value: "0,1" };
  await inParallel(idFilters("trip_id", tripIds, START_BATCH), (ids) => scanStarts(source, [ids, first], starts, Infinity, isCurrent));
  const rest = idFilters("trip_id", tripIds.filter((id) => !starts.has(id)), START_BATCH);
  const budget = { rows: START_ROWS };
  for (const ids of rest) {
    if (budget.rows <= 0 || !isCurrent()) break;
    await scanStarts(source, [ids], starts, budget, isCurrent);
  }
  return starts;
}

/** Every page of one query, keeping each trip's earliest time; a failed page ends this query only. */
async function scanStarts(
  source: ViewerSource,
  filters: Filter[],
  starts: Map<string, number>,
  budget: { rows: number } | number,
  isCurrent: () => boolean,
): Promise<void> {
  const left = () => (typeof budget === "number" ? budget : budget.rows);
  for (let page = 1; left() > 0 && isCurrent(); page += 1) {
    const rows = await source.query("stop_times", filters, page, PAGE).catch(() => null);
    if (!rows) return;
    const col = (name: string) => rows.columns.indexOf(name);
    const [trip, departure, arrival] = [col("trip_id"), col("departure_time"), col("arrival_time")];
    for (const row of rows.rows) {
      const time = gtfsSeconds(row[departure]) ?? gtfsSeconds(row[arrival]);
      const id = row[trip] ?? "";
      if (time !== null && id && time < (starts.get(id) ?? Infinity)) starts.set(id, time);
    }
    if (typeof budget !== "number") budget.rows -= rows.rows.length;
    if (rows.rows.length < PAGE) return;
  }
}

/** Each service's weekdays from calendar.txt; a service listed only in calendar_dates.txt has none. */
async function serviceWeekdays(source: ViewerSource, serviceIds: string[], isCurrent: () => boolean): Promise<Map<string, boolean[]>> {
  const weekdays = new Map<string, boolean[]>();
  await inParallel(idFilters("service_id", serviceIds, PAGE), async (ids) => {
    if (!isCurrent()) return;
    const rows = await source.query("calendar", [ids], 1, PAGE).catch(() => null);
    if (!rows) return;
    const col = (name: string) => rows.columns.indexOf(name);
    for (const row of rows.rows) {
      const runs = CALENDAR_DAYS.map((day) => row[col(day)] === "1");
      if (runs.some(Boolean)) weekdays.set(row[col("service_id")] ?? "", runs);
    }
  });
  return weekdays;
}
