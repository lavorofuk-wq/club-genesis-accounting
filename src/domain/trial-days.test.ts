import { describe, expect, it } from "vitest";
import { isStaffHireDateAfterTrial, staffCandidatesForBusinessDate, type StaffRecord } from "./gms";
import { hasTrialDay, latestTrialDate, trialDates, trialRateOnDate } from "./trial-days";

const person: StaffRecord = {
  id: "trial", name: "田中", note: "", status: "trial", createdAt: "", updatedAt: "",
  trialDate: "2028-02-01", trialHourlyRate: 1_200,
  trialDailyRates: { "2028-02-29": 1_400, "2028-02-05": 1_300 },
};

describe("同月の体入日別時給", () => {
  it("初日と再体入日を日付順に返し、登録日以外に時給を持ち越さない", () => {
    expect(trialDates(person)).toEqual(["2028-02-01", "2028-02-05", "2028-02-29"]);
    expect(trialDates(person).map((date) => trialRateOnDate(person, date))).toEqual([1_200, 1_300, 1_400]);
    expect(trialRateOnDate(person, "2028-02-06")).toBe(0);
    expect(hasTrialDay(person, "2028-03-01")).toBe(false);
    expect(latestTrialDate(undefined)).toBeUndefined();
    expect(hasTrialDay(undefined, person.trialDate!)).toBe(false);
    expect(trialDates({ trialDate: "2027-02-29" })).toEqual([]);
  });

  it("初日の月度訂正を保持し、重複・別月・不正な日付と再体入時給を除く", () => {
    const cast = { ...person, trialHourlyRates: { "2028-02": 2_000 }, trialDailyRates: {
      ...person.trialDailyRates, "2028-02-01": 5_000, "2028-02-30": 5_000,
      "2028-01-31": 5_000, "2028-03-01": 5_000, "2028-02-02": 0, "2028-02-03": -1, "2028-02-04": 3.5,
    } };
    expect(trialDates(cast)).toEqual(trialDates(person));
    expect(trialDates(cast).map((date) => trialRateOnDate(cast, date))).toEqual([2_000, 1_300, 1_400]);
    expect(trialRateOnDate(cast, "2028-02-30")).toBe(0);
    expect(trialRateOnDate(cast, "2028-01-31")).toBe(0);
  });

  it("初日より前の日付は同じ月でも再体入に含めない", () => {
    const staff = { ...person, trialDate: "2028-02-10" };
    expect(hasTrialDay(staff, "2028-02-05")).toBe(false);
    expect(trialRateOnDate(staff, "2028-02-05")).toBe(0);
    expect(trialDates(staff)).toEqual(["2028-02-10", "2028-02-29"]);
    expect(staffCandidatesForBusinessDate([staff], [], "2028-02-05")).toEqual([]);
  });

  it("スタッフの採用日は最終体入日より後とし、旧同日入店の勤務候補は再体入日も体入だけ", () => {
    expect(isStaffHireDateAfterTrial(latestTrialDate(person), "2028-02-29")).toBe(false);
    expect(isStaffHireDateAfterTrial(latestTrialDate(person), "2028-03-01")).toBe(true);
    const active: StaffRecord = { id: "staff", status: "active", name: person.name, note: "",
      hiredAt: "2028-02-29", convertedFromTrialId: person.id, createdAt: "", updatedAt: "" };
    const staff = [person, active];
    expect(staffCandidatesForBusinessDate(staff, [], "2028-02-05")).toEqual([person]);
    expect(staffCandidatesForBusinessDate(staff, [], "2028-02-06")).toEqual([]);
    expect(staffCandidatesForBusinessDate(staff, [], "2028-02-29")).toEqual([person]);
    expect(staffCandidatesForBusinessDate([active], [person], "2028-02-29")).toEqual([]);
    expect(staffCandidatesForBusinessDate(staff, [], "2028-03-01")).toEqual([active]);
  });
});
