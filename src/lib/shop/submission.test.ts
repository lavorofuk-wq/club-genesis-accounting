import { describe, expect, it } from "vitest";
import { buildDailyCasts, calculateCash, type DailyClosing, type PosClosingV3 } from "@/domain/gms";
import type { AccountingWorkspaceData } from "@/domain/month-accounting";
import { calculateConfirmedCashFunding } from "@/domain/cash-funding";
import { shopDay, ShopInputError, shopWorkspace } from "./projection";
import { prepareShopSubmission } from "./submission";

const date = "2026-09-15", month = "2026-09";
const first = { previousClosingId: "", previousBusinessDate: "", previousClosingCash: 200000, openingShortfall: 0, openingPersonalDebt: 0 };
const makeCash = (net: number, context = first) => calculateCash({
  sales: { cashSales: net, totalSales: net, cardSales: 0 }, cashFloat: 200000, expenses: 0,
  regularDailyPayments: 0, trialDailyPayments: 0, staffDailyPayments: 0, driverDailyPayments: 0,
  dispatchCastPayment: 0, dispatchStaffPayment: 0, dispatchFee: 0, actualClosingCash: 0,
  funding: calculateConfirmedCashFunding(context, { companyReplenishment: 0, personalReplenishment: 0, companyTransfer: 0 }, 0, net, true),
});

function sample() {
  const master = { status: "active" as const, hiredAt: "2026-08-01", createdAt: "", updatedAt: "", note: "" };
  const data: AccountingWorkspaceData = {
    casts: [{ ...master, id: "c", name: "在籍", legalName: "非公開", hourlyRates: { "2026-08": 5000 },
      introducerId: "i", attendanceAdvisoryFee: 900, entryAdvisoryFee: 30000 }],
    staff: [{ ...master, id: "s", name: "アルバイト", hourlyRate: 1200, hourlyRates: { [month]: 1400 } },
      { ...master, id: "e", name: "社員", employmentType: "employee" }],
    drivers: [{ ...master, id: "d", name: "送迎", dailyRate: 8000 }],
    introducers: [{ id: "i", name: "紹介元", attendanceAdvisoryEnabled: true, entryAdvisoryEnabled: false,
      feeType: "netSales10", createdAt: "", updatedAt: "", note: "" }],
    liquor: [], closings: [], adjustments: [], archivedCasts: [], archivedStaff: [], introducerEntryEvents: [],
    introducerDeletionCommits: [], introducerMonthEvents: [], monthStates: [], monthSnapshots: [], cashFloat: 200000,
  };
  const shift = { startTime: "20:00", endTime: "02:00", hours: 6 };
  const pos: PosClosingV3 = { businessDate: date, schema: "club-genesis-pos-closing", schemaVersion: 3, status: "closed",
    sales: { cashSales: 60000, cardSales: 0, totalSales: 60000 }, customers: { groupCount: 0, totalCustomers: 0 },
    nominations: { honShimeiCount: 0, jonaiCount: 0 }, transactions: [], castSales: [],
    castWork: [{ ...shift, castId: "p", castName: "在籍", castType: "regular", isTrial: false, breakMinutes: 0 }],
    enteredCasts: [], exitedCasts: [], trialCasts: [], rosterSnapshot: { complete: true, capturedAt: "", casts: [] },
    lifecycleEvents: [], submissionId: "submission", generatedAt: "", checksum: "a".repeat(64),
    checksumAlgorithm: "sha256", checksumCanonicalization: "recursive-key-sort-v1" };
  const value: DailyClosing = {
    id: "daily_20260915", businessDate: date, status: "submitted", updatedAt: "2026-09-16T00:00:00Z",
    submissionId: pos.submissionId, checksum: pos.checksum, sales: pos.sales, customers: pos.customers, nominations: pos.nominations,
    casts: buildDailyCasts(pos, { p: { masterId: "c", name: "在籍", kind: "regular", hourlyRate: 0 } }, [], {}),
    staffWork: [{ ...shift, staffId: "s", name: "アルバイト", kind: "regular", hourlyRate: 0, dailyPayment: 0 }],
    employeePayments: [{ staffId: "e", name: "社員", dailyPayment: 0 }],
    drivers: [{ driverId: "d", name: "送迎", dailyRate: 0, dailyPayment: 0 }],
    expenses: [], staffDailyPaymentTotal: 0, dispatchStaffPayment: 0, dispatchCastPayment: 0,
    dispatchFee: 0, liquorDeliveryAmount: 0, cash: makeCash(60000), posSnapshot: pos,
  };
  return { data, value };
}

function returnedSample() {
  const { data, value } = sample();
  const prior = prepareShopSubmission(data, value);
  prior.status = "returned";
  data.closings = [prior];
  return { data, value, prior };
}

describe("店舗専用の送信準備", () => {
  it("店舗から任意の単価や紹介条件・承認情報が届いても原本の単価と紹介条件だけを採用する", () => {
    const { data, value } = sample();
    value.casts[0].hourlyRate = 3;
    value.casts[0].introducer = { id: "x", name: "偽", feeType: "gross10", attendanceAdvisoryFee: 9, entryAdvisoryFee: 9 };
    value.staffWork[0].hourlyRate = 2;
    value.drivers[0].dailyRate = 1;
    Object.assign(value, { approvedAt: "済", approvedBy: "op", cashRevisionId: "x", submittedBy: "op", shopOperatorUid: "op" });
    Object.assign(value.casts[0], { privateTerms: "残さない" });
    const result = prepareShopSubmission(data, value);
    expect(result.casts[0]).toMatchObject({ hourlyRate: 5000, introducer: { id: "i", name: "紹介元", feeType: "netSales10",
      attendanceAdvisoryFee: 900, entryAdvisoryFee: 0 } });
    expect(result.staffWork[0].hourlyRate).toBe(1400);
    expect(result.drivers[0].dailyRate).toBe(8000);
    expect(result.casts[0]).not.toHaveProperty("privateTerms");
    for (const key of ["approvedAt", "approvedBy", "cashRevisionId", "submittedBy", "shopOperatorUid"]) expect(result).not.toHaveProperty(key);
    expect(value.casts[0].hourlyRate).toBe(3);
  });

  it("紹介者の月度指定、解除、マスタ削除を照合時に反映する", () => {
    const { data, value } = sample();
    data.casts[0].monthlyIntroducers = { "2026-08": { id: "i", name: "紹介元", feeType: "gross10",
      attendanceAdvisoryFee: 300, entryAdvisoryFee: 20000 } };
    expect(prepareShopSubmission(data, value).casts[0].introducer?.feeType).toBe("gross10");
    data.casts[0].monthlyIntroducers[month] = false;
    expect(prepareShopSubmission(data, value).casts[0].introducer).toBeUndefined();
    delete data.casts[0].monthlyIntroducers[month];
    data.introducers = [];
    expect(prepareShopSubmission(data, value).casts[0].introducer).toBeUndefined();
  });

  it("マスタが削除されても同一人物の差戻しは元の単価・紹介条件を維持する", () => {
    const { data, prior, value } = returnedSample();
    data.casts = []; data.staff = []; data.drivers = []; data.introducers = [];
    const result = prepareShopSubmission(data, value, prior.updatedAt);
    expect(result.casts).toEqual(prior.casts);
    expect(result.drivers).toEqual(prior.drivers);
    expect(result.staffWork).toEqual(prior.staffWork);
    expect(result.employeePayments).toEqual(prior.employeePayments);
    value.staffWork[0].name = "別人";
    expect(() => prepareShopSubmission(data, value, prior.updatedAt)).toThrow(ShopInputError);
  });

  it("勤務時刻を訂正した在籍スタッフは月度時給、日払い変更だけなら保存時の時給を維持する", () => {
    const { data, prior, value } = returnedSample();
    data.staff[0].hourlyRates = { [month]: 1550 };
    expect(prepareShopSubmission(data, value, prior.updatedAt).staffWork[0].hourlyRate).toBe(1400);
    Object.assign(value.staffWork[0], { hours: 5, endTime: "01:00" });
    expect(prepareShopSubmission(data, value, prior.updatedAt).staffWork[0].hourlyRate).toBe(1550);
  });

  it("体入キャストの再体入日の時給・明示的訂正・体入スタッフの当日入力に対応する", () => {
    const { data, value } = sample();
    const trial = { status: "trial", trialDate: "2026-09-01", trialHourlyRate: 2500, trialDailyRates: { [date]: 2700 } };
    Object.assign(data.casts[0], trial); Object.assign(data.staff[0], trial);
    Object.assign(value.posSnapshot.castWork[0], { castType: "trial", isTrial: true });
    Object.assign(value.casts[0], { kind: "trial", hourlyRate: 2700 });
    Object.assign(value.staffWork[0], { kind: "trial", hourlyRate: 1800 });
    expect(prepareShopSubmission(data, value).staffWork[0].hourlyRate).toBe(1800);
    value.casts[0].hourlyRate = 2500;
    expect(() => prepareShopSubmission(data, value)).toThrow("体入キャスト");
    value.casts[0].trialRateCorrected = true;
    expect(prepareShopSubmission(data, value).casts[0].hourlyRate).toBe(2500);
    data.casts[0].trialDailyRates = {};
    expect(() => prepareShopSubmission(data, value)).toThrow(ShopInputError);
  });

  it.each(["submitted", "approved", "withdrawn"] as const)("再送・重複のどちらでも %s の書き換えを許可しない", status => {
    const { data, prior, value } = returnedSample();
    prior.status = status;
    expect(() => prepareShopSubmission(data, value, prior.updatedAt)).toThrow(ShopInputError);
    expect(() => prepareShopSubmission(data, value)).toThrow(ShopInputError);
  });

  it("差戻しの更新日時の不一致や月次確定時には止める", () => {
    const { data, prior, value } = returnedSample();
    expect(() => prepareShopSubmission(data, value, "違う版")).toThrow(ShopInputError);
    data.monthStates.push({ month, status: "closed", revision: 1, updatedAt: "", updatedBy: "" });
    expect(() => prepareShopSubmission(data, value, prior.updatedAt)).toThrow(ShopInputError);
  });

  it.each([
    ["新規ID", ({ value }) => { value.id = "daily_20260901"; }],
    ["パス文字", ({ value }) => { value.casts[0].masterId = "a/b"; }],
    ["特殊キー", ({ value }) => { value.posSnapshot.source = { ".sv": "timestamp" }; }],
    ["勤務の別人", ({ value }) => { value.casts[0].name = "別人"; }],
    ["旧送迎", ({ value }) => { value.casts[0].transportFee = 500; }],
    ["旧美容室手当", ({ value }) => { value.casts[0].beautyAllowance = 500; }],
    ["本指名本数", ({ value }) => { value.casts[0].honShimeiCount = 1; }],
    ["場内指名本数", ({ value }) => { value.casts[0].banaiShimeiCount = 1; }],
    ["同伴本数", ({ value }) => { value.casts[0].dohanCount = 1; }],
    ["同伴バック", ({ value }) => { value.casts[0].dohanBack = 5000; }],
    ["入店取消", ({ data }) => { data.archivedCasts = [{ ...data.casts[0], entryCancelledAt: date }]; }],
    ["採用前のキャスト", ({ data }) => { data.casts[0].hiredAt = "2026-09-16"; }],
    ["スタッフ区分", ({ value }) => { value.staffWork[0].kind = "trial"; }],
    ["社員をアルバイト欄へ", ({ value }) => { Object.assign(value.staffWork[0], { staffId: "e", name: "社員" }); }],
    ["社員の退職後", ({ data }) => { data.staff[1].departedAt = "2026-09-14"; }],
    ["社員の別人", ({ value }) => { value.employeePayments![0].name = "別人"; }],
    ["ドライバーの別人", ({ value }) => { value.drivers[0].name = "別人"; }],
    ["ドライバーの採用前", ({ data }) => { data.drivers[0].hiredAt = "2026-09-16"; }],
    ["つり銭変更", ({ data }) => { data.cashFloat = 999; }],
    ["前日情報不一致", ({ value }) => { value.cash.funding!.previousClosingCash = 123; }],
  ] as Array<[string, (input: ReturnType<typeof sample>) => void]>)("%s を拒否", (_, change) => {
    const input = sample();
    change(input);
    expect(() => prepareShopSubmission(input.data, input.value)).toThrow(ShopInputError);
  });

  it("店舗に前日余剰を見せず、再送で復元し、余剰間での変更でも理由を要求する", () => {
    const { data, prior } = returnedSample();
    const previous = { ...prior, id: "daily_20260914", businessDate: "2026-09-14", status: "approved" as const, cash: makeCash(12345) };
    prior.cash = makeCash(60000, { ...first, previousClosingId: previous.id, previousBusinessDate: previous.businessDate, previousClosingCash: 212345 });
    data.closings.push(previous);
    const hidden = shopWorkspace(data, month).store.closings[0];
    const value = { ...hidden, status: "submitted" as const };
    expect(hidden.cash.funding?.previousClosingCash).toBe(200000);
    expect(prepareShopSubmission(data, value, prior.updatedAt).cash).toEqual(prior.cash);
    previous.cash = makeCash(67890);
    const day = shopDay(data, { businessDate: date, references: [], items: [], closingId: prior.id, expectedUpdatedAt: prior.updatedAt });
    expect(day.previousCashChanged).toBe(true);
    expect(day.cashContext.previousClosingCash).toBe(200000);
    expect(() => prepareShopSubmission(data, value, prior.updatedAt)).toThrow("変更理由");
    value.cashRevisionReason = "前日の記録変更を確認";
    expect(prepareShopSubmission(data, value, prior.updatedAt).cash.funding?.previousClosingCash).toBe(267890);
  });
});
