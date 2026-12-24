import { getLatestTelemetry, metricValue, type MetricKey, type TelemetrySnapshot } from "./telemetry";
import { getLanguage } from "./i18n";

export interface TextVariable {
  variable: string;
  label: string;
  example: string;
}

export const AVAILABLE_TEXT_VARIABLES: TextVariable[] = [
  { variable: "{HH:MM}", label: "Time (24h)", example: "14:30" },
  { variable: "{HH:MM:SS}", label: "Time with seconds", example: "14:30:45" },
  { variable: "{hh:mm A}", label: "Time (12h)", example: "02:30 PM" },
  { variable: "{DD.MM.YYYY}", label: "Date (DD.MM.YYYY)", example: "18.09.2026" },
  { variable: "{DD-MM-YYYY}", label: "Date (DD-MM-YYYY)", example: "18-09-2026" },
  { variable: "{DD.MM}", label: "Short date", example: "18.09" },
  { variable: "{DAY}", label: "Day of week", example: "Friday" },
  { variable: "{MONTH}", label: "Month name", example: "September" },
  { variable: "{CPU}", label: "CPU load", example: "37" },
  { variable: "{CPU_FREQ}", label: "CPU frequency", example: "4200" },
  { variable: "{CPU_TEMP}", label: "CPU temperature", example: "58" },
  { variable: "{GPU}", label: "GPU load", example: "64" },
  { variable: "{GPU_FREQ}", label: "GPU frequency", example: "1900" },
  { variable: "{GPU_TEMP}", label: "GPU temperature", example: "71" },
  { variable: "{GPU_POWER}", label: "GPU power", example: "180" },
];

/** Metric token -> daemon metric plus its unit. Same availability rules as the widget. */
const METRIC_TOKENS: { token: string; metric: MetricKey }[] = [
  { token: "CPU_FREQ", metric: "cpu_freq" },
  { token: "CPU_TEMP", metric: "cpu_temp" },
  { token: "CPU", metric: "cpu_usage" },
  { token: "GPU_FREQ", metric: "gpu_freq" },
  { token: "GPU_TEMP", metric: "gpu_temp" },
  { token: "GPU_POWER", metric: "gpu_power" },
  { token: "GPU", metric: "gpu_usage" },
];

/** Shown instead of a number when the sensor has no source; a quiet state, not an error. */
const NO_VALUE = "—";

export function hasMetricVariables(text: string): boolean {
  return METRIC_TOKENS.some((entry) => new RegExp(`\\{${entry.token}\\}`, "i").test(text));
}

export function hasGpuVariables(text: string): boolean {
  return METRIC_TOKENS.some((entry) => entry.metric.startsWith("gpu") && new RegExp(`\\{${entry.token}\\}`, "i").test(text));
}

function padZero(num: number): string {
  return num < 10 ? `0${num}` : String(num);
}

export function hasDynamicVariables(text: string): boolean {
  return (
    /\{(HH:MM(:SS)?|hh:mm\s*A|DD[-.]MM([-.]YYYY)?|DAY|MONTH|time|date)\}/i.test(text) ||
    hasMetricVariables(text)
  );
}

const EN_NAMES = {
  days: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  months: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
};

/**
 * Standalone forms, capitalised like the English ones: {DAY} and {MONTH}
 * usually stand alone, as a heading or a label. The daemon has the same lists.
 */
const RU_NAMES = {
  days: ["Воскресенье", "Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота"],
  months: ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"],
};

/** Every name {DAY} and {MONTH} can turn into, for measuring the widest one. */
export function calendarNames(): { days: string[]; months: string[] } {
  return getLanguage() === "ru" ? RU_NAMES : EN_NAMES;
}

export function resolveDynamicText(
  template: string,
  now = new Date(),
  snapshot: TelemetrySnapshot | null = getLatestTelemetry()
): string {
  if (!template || !template.includes("{")) {
    return template;
  }

  const hours = now.getHours();
  const minutes = now.getMinutes();
  const seconds = now.getSeconds();
  const day = now.getDate();
  const month = now.getMonth() + 1;
  const year = now.getFullYear();

  const hh24 = padZero(hours);
  const mm = padZero(minutes);
  const ss = padZero(seconds);
  const dd = padZero(day);
  const MM = padZero(month);

  const hours12 = hours % 12 || 12;
  const hh12 = padZero(hours12);
  const ampm = hours >= 12 ? "PM" : "AM";

  const { days: dayNames, months: monthNames } = calendarNames();

  let resolved = template;
  for (const entry of METRIC_TOKENS) {
    const pattern = new RegExp(`\\{${entry.token}\\}`, "gi");
    if (!pattern.test(resolved)) continue;
    const value = metricValue(snapshot, entry.metric);
    // The number alone: a unit belongs in the text the person writes around it.
    resolved = resolved.replace(pattern, value === null ? NO_VALUE : String(Math.round(value)));
  }

  return resolved
    .replace(/\{HH:MM:SS\}/gi, `${hh24}:${mm}:${ss}`)
    .replace(/\{HH:MM\}/gi, `${hh24}:${mm}`)
    .replace(/\{time\}/gi, `${hh24}:${mm}`)
    .replace(/\{hh:mm\s*A\}/gi, `${hh12}:${mm} ${ampm}`)
    .replace(/\{DD\.MM\.YYYY\}/gi, `${dd}.${MM}.${year}`)
    .replace(/\{DD-MM-YYYY\}/gi, `${dd}-${MM}-${year}`)
    .replace(/\{date\}/gi, `${dd}.${MM}.${year}`)
    .replace(/\{DD\.MM\}/gi, `${dd}.${MM}`)
    .replace(/\{DD-MM\}/gi, `${dd}-${MM}`)
    .replace(/\{DAY\}/gi, dayNames[now.getDay()])
    .replace(/\{MONTH\}/gi, monthNames[now.getMonth()]);
}
