import { describe, expect, it } from "vitest";
import type { CastRecord, DailyClosing, StaffRecord } from "@/domain/gms";
import { findRepeatTrials, trialHistory } from "./trial-history";

const day = "2026-09-12";
const staff: StaffRecord = {
  id: "s", name: "ひかり", status: "trial", note: "", createdAt: "", updatedAt: "",
  trialDate: "2026-09-01", trialHourlyRate: 1200,
};
const cast: CastRecord = {
  ...staff, id: "c", legalName: "山田光", hourlyRates: {}, trialHourlyRate: 3000,
  trialHourlyRates: { "2026-09": 3500 }, trialDailyRates: { "2026-09-05": 4000 },
};

describe("営業日の体入検索", () => {
  it("同月の完全一致だけを返し、同名別人を区別する", () => {
    const other = { ...cast, id: "c2", legalName: "佐藤光" };
    const people = [cast, other, { ...cast, id: "c3", name: "ひかり2" }];
    for (const query of ["", " ", "ひか", "ヒカリ", "光"]) {
      expect(findRepeatTrials(people, query, day)).toEqual([]);
    }
    expect(findRepeatTrials(people, " ひかり ", day)).toEqual([cast, other]);
    expect(findRepeatTrials([staff], staff.name, day)).toEqual([staff]);
  });

  it("初回当日・再体入済み・別月・未来・不正な日付を除外する", () => {
    for (const date of ["2026-09-01", "2026-09-05", "2026-10-01", "2026-09-31", ""]) {
      expect(findRepeatTrials([cast], cast.name, date)).toEqual([]);
    }
    const people = ["2026-08-31", "2026-09-00", "2026-09-13", undefined].map((trialDate) => ({ ...staff, trialDate }));
    expect(findRepeatTrials(people, staff.name, day)).toEqual([]);
  });

  it("入店済み・削除済み・社員・在籍を除外する", () => {
    expect(findRepeatTrials([
      { ...cast, convertedToCastId: "active" }, { ...staff, convertedToStaffId: "active" },
      { ...cast, deletedAt: day }, { ...staff, deletedAt: day },
      { ...staff, employmentType: "employee" }, { ...cast, status: "active" },
    ], cast.name, day)).toEqual([]);
  });
});

describe("体入履歴の時給と使用状況", () => {
  const first = { businessDate: staff.trialDate, casts: [
    { kind: "trial", masterId: "c", hourlyRate: 3000 },
  ], staffWork: [{ kind: "trial", staffId: "s", hourlyRate: 1500 }] } as DailyClosing;
  it("初日の既存月度時給、訂正済み時給、本人の再体入日を区別する", () => {
    const second = { businessDate: "2026-09-05", casts: [
      { kind: "trial", masterId: "c2", hourlyRate: 9000 },
    ] } as DailyClosing;
    expect(trialHistory(cast, [first, second])).toEqual([
      { date: staff.trialDate, rate: 3500, used: true },
      { date: second.businessDate, rate: 4000, used: false },
    ]);
    const corrected = { ...first, casts: [{ ...first.casts[0], trialRateCorrected: true as const, hourlyRate: 4500 }] };
    expect(trialHistory(cast, [corrected])[0].rate).toBe(4500);
    expect(trialHistory(cast, [{ ...second, casts: [{ ...second.casts[0], masterId: cast.id }] }])[1]).toEqual({
      date: second.businessDate, rate: 9000, used: true,
    });
  });
  it("体入スタッフの実際の登録時給を本人の勤務から得る", () => {
    expect(trialHistory(staff, [first])).toEqual([{ date: staff.trialDate, rate: 1500, used: true }]);
    expect(trialHistory(staff, [])).toEqual([{ date: staff.trialDate, rate: 1200, used: false }]);
  });
});
