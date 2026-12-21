import { addUtcDays } from "../src/dates";

/** Local "today" for fixtures: 2026-12-21 in UTC-08:00. */
export const NOW = new Date("2026-12-21T20:00:00.000Z");
export const TODAY = "2026-12-21";
const TZ = "-08:00";

export type Fixtures = Record<string, Array<Record<string, unknown>>>;

export interface FakeOura {
  fetch: typeof fetch;
  requests: URL[];
}

/**
 * A fake Oura v2 API over fixture records: filters by start_date/end_date (end exclusive) or
 * start_datetime/end_datetime, honours `fields`, paginates, and can answer 401 for missing scopes.
 */
export function fakeOuraApi(
  fixtures: Fixtures,
  options: { missingScopes?: Record<string, string>; pageSize?: number } = {},
): FakeOura {
  const requests: URL[] = [];
  const pageSize = options.pageSize ?? 1000;
  const impl = async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    requests.push(url);
    const collection = url.pathname.replace("/v2/usercollection/", "");
    const scope = options.missingScopes?.[collection];
    if (scope) {
      return Response.json({ detail: `Token is not authorized access ${scope} scope.` }, { status: 401 });
    }
    if (collection === "personal_info") {
      return Response.json(fixtures.personal_info?.[0] ?? { id: "owner-1", age: 40 });
    }
    let items = fixtures[collection] ?? [];
    const start = url.searchParams.get("start_date");
    const end = url.searchParams.get("end_date");
    if (start && end) {
      items = items.filter((item) => {
        const day = (item.day ?? item.start_day) as string;
        return day >= start && day < end;
      });
    }
    const startDt = url.searchParams.get("start_datetime");
    const endDt = url.searchParams.get("end_datetime");
    if (startDt && endDt) {
      items = items.filter((item) => {
        const t = Date.parse(item.timestamp as string);
        return t >= Date.parse(startDt) && t < Date.parse(endDt);
      });
    }
    if (url.searchParams.get("latest") === "true") {
      items = items.slice(-1);
    }
    const fields = url.searchParams.get("fields");
    if (fields) {
      const keep = new Set([...fields.split(","), "id"]);
      items = items.map((item) => Object.fromEntries(Object.entries(item).filter(([k]) => keep.has(k))));
    }
    const offset = Number(url.searchParams.get("next_token") ?? 0);
    const page = items.slice(offset, offset + pageSize);
    const next = offset + pageSize < items.length ? String(offset + pageSize) : null;
    return Response.json({ data: page, next_token: next });
  };
  return { fetch: impl as typeof fetch, requests };
}

/** A realistic month of data ending today, with a bad last night and an alcohol tag pattern. */
export function monthOfData(days = 35): Fixtures {
  const fx: Fixtures = {
    daily_readiness: [],
    daily_sleep: [],
    sleep: [],
    daily_activity: [],
    daily_stress: [],
    daily_spo2: [],
    daily_resilience: [],
    sleep_time: [],
    workout: [],
    session: [],
    enhanced_tag: [],
    heartrate: [],
    vO2_max: [],
    daily_cardiovascular_age: [],
    ring_configuration: [
      { id: "r1", hardware_type: "gen4", firmware_version: "2.9.1", color: "silver", design: "heritage", size: 9, set_up_at: "2025-01-02T10:00:00Z" },
    ],
    ring_battery_level: [{ timestamp: "2026-12-21T19:00:00Z", level: 64, charging: false, in_charger: false }],
    rest_mode_period: [],
    personal_info: [{ id: "owner-1", age: 40, biological_sex: "male", weight: 80, height: 1.8 }],
  };
  for (let i = days - 1; i >= 0; i -= 1) {
    const day = addUtcDays(TODAY, -i);
    const prev = addUtcDays(day, -1);
    const worstNight = i === 0;
    const alcohol = i % 7 === 3; // tag on day D -> worse night on D+1 (i % 7 === 2)
    const afterAlcohol = i % 7 === 2;
    const hrv = worstNight ? 12 : afterAlcohol ? 22 : 40 + (i % 3);
    const lowHr = worstNight ? 85 : afterAlcohol ? 62 : 54 + (i % 2);
    fx.daily_readiness!.push({
      id: `rd-${day}`,
      day,
      score: worstNight ? 50 : afterAlcohol ? 68 : 82 + (i % 4),
      temperature_deviation: worstNight ? 0.9 : 0.1,
      contributors: worstNight
        ? { resting_heart_rate: 1, body_temperature: 30, hrv_balance: 63, sleep_balance: 100, previous_night: 100 }
        : { resting_heart_rate: 90, body_temperature: 95, hrv_balance: 85, sleep_balance: 90, previous_night: 88 },
      timestamp: `${day}T00:00:00.000+00:00`,
    });
    fx.daily_sleep!.push({
      id: `ds-${day}`,
      day,
      score: worstNight ? 58 : afterAlcohol ? 66 : 80 + (i % 5),
      contributors: { deep_sleep: worstNight ? 40 : 90, efficiency: 80, latency: 75, rem_sleep: 85, restfulness: 70, timing: 90, total_sleep: 85 },
      timestamp: `${day}T00:00:00.000+00:00`,
    });
    fx.sleep!.push({
      id: `sl-${day}`,
      day,
      type: "long_sleep",
      bedtime_start: `${prev}T23:${String(10 + (i % 4) * 5).padStart(2, "0")}:00.000${TZ}`,
      bedtime_end: `${day}T07:05:00.000${TZ}`,
      total_sleep_duration: worstNight ? 18_000 : 26_000,
      time_in_bed: 28_500,
      awake_time: 2_500,
      deep_sleep_duration: worstNight ? 1_800 : 5_400,
      light_sleep_duration: 14_000,
      rem_sleep_duration: 6_600,
      efficiency: 88,
      latency: 600,
      lowest_heart_rate: lowHr,
      average_heart_rate: lowHr + 6,
      average_hrv: hrv,
      average_breath: 14.5,
      restless_periods: 200,
      sleep_phase_5_min: "4422211333112222333344",
      heart_rate: { interval: 300, items: Array.from({ length: 96 }, (_, k) => lowHr + (k % 5)), timestamp: `${prev}T23:10:00.000${TZ}` },
      hrv: { interval: 300, items: Array.from({ length: 96 }, () => hrv), timestamp: `${prev}T23:10:00.000${TZ}` },
      movement_30_sec: "1".repeat(960),
    });
    if (i === 1) {
      // A nap that must not be mistaken for the main sleep.
      fx.sleep!.push({
        id: `nap-${day}`,
        day,
        type: "late_nap",
        bedtime_start: `${prev}T16:00:00.000${TZ}`,
        bedtime_end: `${prev}T16:45:00.000${TZ}`,
        total_sleep_duration: 2_400,
        time_in_bed: 2_700,
      });
    }
    fx.daily_activity!.push({
      id: `ac-${day}`,
      day,
      score: 75,
      steps: 8_000 + i * 10,
      active_calories: 400,
      total_calories: 2_500,
      high_activity_time: 600,
      medium_activity_time: 1_800,
      low_activity_time: 7_200,
      sedentary_time: 30_000,
      non_wear_time: 0,
      contributors: { meet_daily_targets: 60, move_every_hour: 100, recovery_time: 100, stay_active: 80, training_frequency: 90, training_volume: 85 },
      timestamp: `${day}T04:00:00.000${TZ}`,
      met: { interval: 60, items: Array.from({ length: 1440 }, () => 1.2), timestamp: `${day}T04:00:00.000${TZ}` },
      class_5_min: "2".repeat(288),
    });
    fx.daily_stress!.push({ id: `st-${day}`, day, day_summary: worstNight ? "stressful" : "normal", stress_high: 6_300, recovery_high: 1_800 });
    fx.daily_spo2!.push({ id: `ox-${day}`, day, spo2_percentage: { average: 96.4 }, breathing_disturbance_index: 4 });
    fx.daily_resilience!.push({ id: `rs-${day}`, day, level: i < 10 ? "solid" : "adequate", contributors: { sleep_recovery: 70, daytime_recovery: 60, stress: 50 } });
    if (alcohol) {
      fx.enhanced_tag!.push({ id: `tg-${day}`, tag_type_code: "tag_generic_alcohol", custom_name: null, comment: "", start_day: day, end_day: day, start_time: `${day}T20:00:00${TZ}` });
    }
    if (i % 3 === 0) {
      fx.workout!.push({
        id: `wo-${day}`,
        day,
        activity: "running",
        label: null,
        intensity: "moderate",
        calories: 412.7,
        distance: 6_200,
        start_datetime: `${day}T07:30:00.000${TZ}`,
        end_datetime: `${day}T08:15:00.000${TZ}`,
        source: "confirmed",
      });
    }
    if (i % 30 === 0) {
      fx.vO2_max!.push({ id: `v-${day}`, day, timestamp: `${day}T00:00:00${TZ}`, vo2_max: 44 - Math.floor(i / 30) });
      fx.daily_cardiovascular_age!.push({ id: `c-${day}`, day, vascular_age: 36, pulse_wave_velocity: 7.1 });
    }
  }
  fx.sleep_time!.push({ id: "t1", day: addUtcDays(TODAY, -1), optimal_bedtime: { day_tz: -28800, start_offset: -8100, end_offset: -4500 }, recommendation: "follow_optimal_bedtime", status: "optimal_found" });
  fx.session!.push({ id: "se1", day: addUtcDays(TODAY, -2), type: "meditation", start_datetime: `${addUtcDays(TODAY, -2)}T12:00:00.000${TZ}`, end_datetime: `${addUtcDays(TODAY, -2)}T12:10:00.000${TZ}`, mood: "good" });
  // Heart rate today (UTC timestamps), every 5 minutes from local 06:00 to 12:00.
  for (let m = 0; m < 360; m += 5) {
    const t = new Date(Date.parse(`${TODAY}T14:00:00Z`) + m * 60_000).toISOString();
    fx.heartrate!.push({ timestamp: t, bpm: 60 + (m % 30), source: m < 90 ? "rest" : "awake" });
  }
  return fx;
}
