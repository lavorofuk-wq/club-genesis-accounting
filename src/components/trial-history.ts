import type { CastRecord, DailyClosing, StaffRecord } from "@/domain/gms";
import { hasTrialDay, realBusinessDate, trialDates, trialRateOnDate } from "@/domain/trial-days";

export type TrialPerson = CastRecord | StaffRecord;

export function findRepeatTrials(people: readonly TrialPerson[], query: string, date: string) {
  const name = query.trim();
  if (!name || !realBusinessDate(date)) return [];
  const month = date.slice(0, 7);
  return people.filter((person) => person.status === "trial" && !person.deletedAt
    && person.name === name && realBusinessDate(person.trialDate) && person.trialDate.slice(0, 7) === month && person.trialDate < date
    && ("legalName" in person ? !person.convertedToCastId && !person.entryCancelledAt
      : !person.convertedToStaffId && !person.employmentType)
    && !hasTrialDay(person, date));
}

export function trialHistory(person: TrialPerson, closings: readonly DailyClosing[]) {
  return trialDates(person).map((date) => {
    const closing = closings.find((item) => item.businessDate === date);
    const cast = "legalName" in person
      ? closing?.casts?.find((row) => row.kind === "trial" && row.masterId === person.id) : undefined;
    const staff = !("legalName" in person)
      ? closing?.staffWork?.find((row) => row.kind === "trial" && row.staffId === person.id) : undefined;
    const recorded = cast && (cast.trialRateCorrected || date !== person.trialDate) ? cast.hourlyRate : staff?.hourlyRate;
    return { date, rate: recorded ?? trialRateOnDate(person, date), used: Boolean(cast || staff) };
  });
}
