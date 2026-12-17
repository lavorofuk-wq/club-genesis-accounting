import { castTrialRateForMonth } from "./cast-monthly";
import type { CastRecord } from "./gms";

// スタッフは月別の trialHourlyRates を持たず、初日の trialHourlyRate を使用する。
type TrialPerson = Pick<CastRecord, "trialDate" | "trialHourlyRate" | "trialHourlyRates" | "trialDailyRates">;

export function realBusinessDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

/** 初日は従来の項目を正とし、別の月や不正な再体入日を候補に含めない。 */
export function hasTrialDay(person: TrialPerson | undefined, date: string) {
  if (!realBusinessDate(person?.trialDate) || !realBusinessDate(date)) return false;
  if (date === person.trialDate) return true;
  const rate = person.trialDailyRates?.[date];
  return date > person.trialDate && date.slice(0, 7) === person.trialDate.slice(0, 7)
    && typeof rate === "number" && Number.isSafeInteger(rate) && rate > 0;
}

export function trialRateOnDate(person: TrialPerson | undefined, date: string): number {
  if (!person || !hasTrialDay(person, date)) return 0;
  if (date === person.trialDate) return castTrialRateForMonth(person, date.slice(0, 7));
  return person.trialDailyRates?.[date] ?? 0;
}

export function trialDates(person: TrialPerson | undefined): string[] {
  if (!realBusinessDate(person?.trialDate)) return [];
  return [person.trialDate, ...Object.keys(person.trialDailyRates ?? {})
    .filter((date) => date !== person.trialDate && hasTrialDay(person, date))].sort();
}

export function latestTrialDate(person: TrialPerson | undefined): string | undefined {
  return trialDates(person).at(-1);
}
