import { removeNewExpensesForLegacy } from "./legacy-expense-fixture.test-helper";
import { afterEach, describe, expect, it, vi } from "vitest";
import { calculateCashFunding, cashFundingContext } from "./cash-funding";
import { legacyBottleSourceKey } from "./gms";
import { calculateCastWithholding } from "./cast-withholding";
import { castHasApprovedRegularWork, castIntroducerForDisplay, castSharedIntroducerMemberForMonth, castStatusForMonth } from "./cast-monthly";
import { buildCastSalesRankingRoster } from "./cast-sales-ranking";
import type {
  CastRecord,
  CastReward,
  DailyCast,
  DailyClosing,
  IntroducerDeletionCommit,
  IntroducerRecord,
  IntroducerMonthEvent,
  MonthlyAdjustments,
  StaffRecord,
  WorkspaceData,
} from "./gms";
import {
  buildMonthlySnapshot,
  calculateIntroducerPayments,
  calculateMonthlyAccounting,
  calculateStaffPayroll,
  canFinalizeMonthlyAccounting,
  MONTHLY_CALCULATION_VERSION,
  MONTHLY_SNAPSHOT_SCHEMA_VERSION,
  supportsSalesRewardYenSnapshot,
  supportsAutomaticCastWithholdingSnapshot,
  monthlySourceFingerprint,
  monthlyAccountingWarnings,
  normalizeIntroducerDeletionCommit,
  normalizeIntroducerMonthEvent,
  normalizeMonthlyAccountingSnapshot,
  type IntroducerEntryEvent,
  type MonthlyAccountingSnapshot,
} from "./month-accounting";

afterEach(() => vi.unstubAllGlobals());

const month = "2026-09";

function adjustments(overrides: Partial<MonthlyAdjustments> = {}): MonthlyAdjustments {
  return {
    month,
    withholdingByCast: {},
    staffSalesAllowance: {},
    staffBottleAllowance: {},
    driverRemoteAllowance: {},
    fixedExpenses: [],
    cardFee: 0,
    legacyBottleClassifications: {},
    revision: 1,
    updatedAt: "2026-09-30T12:00:00.000Z",
    updatedBy: "accounting-user",
    ...overrides,
  };
}

function workspace(overrides: Partial<WorkspaceData> = {}): WorkspaceData {
  // 給与・紹介料のテストでは、日次現金の明示確認が完了した状態を前提にする。
  // 未入力を0円とみなさない検証はmonth-cash-funding.test.tsで独立して行う。
  const previous: DailyClosing[] = [];
  for (const row of [...(overrides.closings || [])].sort((a, b) => a.businessDate.localeCompare(b.businessDate))) {
    if (!row.cash.funding && !previous.some((prior) => prior.businessDate === row.businessDate || prior.id === row.id)) {
      const context = cashFundingContext(previous, row.businessDate, row.cash.cashFloat);
      row.cash.funding = calculateCashFunding(context, { companyReplenishment: context.openingShortfall,
        personalReplenishment: 0, companyTransfer: 0 }, row.cash.cashProfit, true);
    }
    previous.push(row);
  }
  return {
    casts: [],
    staff: [],
    drivers: [],
    introducers: [],
    liquor: [],
    closings: [],
    adjustments: [],
    cashFloat: 200_000,
    ...overrides,
  };
}

function cast(overrides: Partial<CastRecord> = {}): CastRecord {
  return {
    id: "cast-1",
    name: "花子",
    legalName: "山田花子",
    status: "active",
    hiredAt: "2026-09-01",
    hourlyRates: { [month]: 3_000 },
    note: "",
    createdAt: "2026-09-01T10:00:00.000Z",
    updatedAt: "2026-09-01T10:00:00.000Z",
    ...overrides,
  };
}

function staff(overrides: Partial<StaffRecord> = {}): StaffRecord {
  return {
    id: "staff-1",
    name: "スタッフ一郎",
    status: "active",
    hiredAt: "2026-09-02",
    hourlyRate: 2_000,
    note: "",
    createdAt: "2026-09-01T10:00:00.000Z",
    updatedAt: "2026-09-01T10:00:00.000Z",
    ...overrides,
  };
}

function introducer(overrides: Partial<IntroducerRecord> = {}): IntroducerRecord {
  return {
    id: "introducer-1",
    name: "紹介者A",
    feeType: "sales10",
    attendanceAdvisoryEnabled: false,
    entryAdvisoryEnabled: true,
    note: "",
    createdAt: "2026-09-01T10:00:00.000Z",
    updatedAt: "2026-09-01T10:00:00.000Z",
    ...overrides,
  };
}

function introducerMonthEvent(overrides: Partial<IntroducerMonthEvent> = {}): IntroducerMonthEvent {
  return {
    id: "cast-1",
    month,
    castId: "cast-1",
    castName: "花子",
    state: "deleted",
    deletedIntroducerId: "introducer-1",
    deletedIntroducerName: "紹介者A",
    deletedAt: "2026-09-15T03:00:00.000Z",
    deletedBy: "op-user",
    revision: 1,
    createdAt: "2026-09-15T03:00:00.000Z",
    createdBy: "op-user",
    updatedAt: "2026-09-15T03:00:00.000Z",
    updatedBy: "op-user",
    ...overrides,
  };
}

function introducerDeletionCommit(overrides: Partial<IntroducerDeletionCommit> = {}): IntroducerDeletionCommit {
  return {
    id: "introducer-1",
    introducerId: "introducer-1",
    introducerName: "紹介者A",
    month,
    token: "delete-token",
    owner: "op-user",
    deletedAtMs: Date.parse("2026-09-15T03:00:00.000Z"),
    completedAt: "2026-09-15T03:00:00.000Z",
    completedAtMs: Date.parse("2026-09-15T03:00:00.000Z") + 1,
    linkedCastIds: ["cast-1"],
    ...overrides,
  };
}

function dailyCast(overrides: Partial<DailyCast> = {}): DailyCast {
  return {
    masterId: "cast-1",
    posCastId: "pos-cast-1",
    name: "花子",
    kind: "regular",
    startTime: "20:00",
    endTime: "00:00",
    hours: 4,
    hourlyRate: 3_000,
    honShimeiCount: 0,
    banaiShimeiCount: 0,
    dohanCount: 0,
    dohanBack: 0,
    honShimeiSales: 0,
    jonaiExtensionSales: 0,
    drinkSales: 0,
    drinkAllocations: [],
    bottles: [],
    liquorCost: 0,
    beautyAllowance: 0,
    dailyPayment: 0,
    advancePayment: 0,
    transportFee: 0,
    ...overrides,
  };
}

function approvedClosing(overrides: Partial<DailyClosing> = {}): DailyClosing {
  return {
    id: "closing-1",
    businessDate: "2026-09-02",
    status: "approved",
    submissionId: "submission-1",
    checksum: "a".repeat(64),
    sales: { cashSales: 0, cardSales: 0, totalSales: 0 },
    customers: { groupCount: 0, totalCustomers: 0 },
    nominations: { honShimeiCount: 0, jonaiCount: 0 },
    casts: [],
    staffWork: [],
    drivers: [],
    expenses: [],
    staffDailyPaymentTotal: 0,
    dispatchStaffPayment: 0,
    dispatchCastPayment: 0,
    dispatchFee: 0,
    liquorDeliveryAmount: 0,
    cash: {
      cashSales: 0,
      cardSales: 0,
      totalSales: 0,
      cashFloat: 200_000,
      expenseAndPaymentTotal: 0,
      expectedClosingCash: 200_000,
      cashProfit: 0,
      actualClosingCash: 200_000,
      difference: 0,
    },
    posSnapshot: { transactions: [] } as unknown as DailyClosing["posSnapshot"],
    approvedAt: "2026-09-03T03:00:00.000Z",
    approvedBy: "accounting-user",
    updatedAt: "2026-09-03T03:00:00.000Z",
    ...overrides,
  };
}

describe("月次会計ドメイン", () => {
  function hourlyYenSnapshot() {
    const closing = approvedClosing({
      casts: [dailyCast({ hours: 4.25, endTime: "00:15", hourlyRate: 3500, dailyPayment: 14870, beautyAllowance: 500 })],
      staffWork: [{ staffId: "staff-1", name: "スタッフ一郎", kind: "trial", startTime: "20:00", endTime: "00:15", hours: 4.25, hourlyRate: 1507, dailyPayment: 6400 }],
      staffDailyPaymentTotal: 6400,
      cash: { cashSales: 0, cardSales: 0, totalSales: 0, cashFloat: 200000, expenseAndPaymentTotal: 21270, expectedClosingCash: 178730, cashProfit: -21270, actualClosingCash: 178730, difference: 0 },
    });
    const source = workspace({ casts: [cast({ hourlyRates: { [month]: 3500 } })], staff: [staff()], closings: [closing] });
    const input = adjustments({ staffSalesAllowance: { "staff-1": 301 }, staffBottleAllowance: { "staff-1": 202 } });
    const results = calculateMonthlyAccounting(source, month, input);
    const snapshot = buildMonthlySnapshot(month, 1, "a".repeat(64), input, results, source.closings, "accounting-user", "2026-09-30T23:59:59.000Z");
    return { source, input, results, snapshot };
  }

  function salesRateSnapshot(sales: number) {
    const referral = introducer({ feeType: "gross10", entryAdvisoryEnabled: false });
    const row = dailyCast({
      honShimeiSales: sales - 10_000,
      jonaiExtensionSales: 10_000,
      beautyAllowance: 500,
      bottles: [{ itemId: "rate-test-bottle", name: "テスト商品", kind: "champagneWine", quantity: 1,
        salesAmount: 40_000, costAmount: 20_000, specialCost: false }],
      liquorCost: 20_000,
      introducer: { id: referral.id, name: referral.name, feeType: referral.feeType,
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0 },
    });
    const closing = approvedClosing({ casts: [row], sales: { cashSales: 0, cardSales: sales, totalSales: sales } });
    closing.cash.cardSales = sales;
    closing.cash.totalSales = sales;
    const source = workspace({ casts: [cast({ introducerId: referral.id })], introducers: [referral], closings: [closing] });
    const input = adjustments({ legacyBottleClassifications: { [legacyBottleSourceKey(closing, row, 0)]: "honShimei" } });
    const results = calculateMonthlyAccounting(source, month, input);
    const snapshot = buildMonthlySnapshot(month, 1, "a".repeat(64), input, results, source.closings, "accounting-user", "2026-09-30T23:59:59.000Z");
    return { source, input, results, snapshot };
  }

  it.each([
    ["2.50.1", false], ["2.50.99", false], ["2.51.0", true], ["2.51.1", true],
    ["2.100.0", true], ["3.0.0", true], ["2.051.0", false], ["2.51.00", false], ["2.51.0-dev", false],
  ])("計算版%sの自動源泉保存検証は%s", (version, expected) => {
    expect(supportsAutomaticCastWithholdingSnapshot(version)).toBe(expected);
  });

  it("新規確定の自動税額を保持し、旧入力を計算に使わず原本と手入力履歴を変更しない", () => {
    const { source, input } = salesRateSnapshot(1_210_000);
    input.withholdingByCast["cast-1"] = 9123;
    const before = structuredClone({ source, input });
    const results = calculateMonthlyAccounting(source, month, input);
    expect(results.castRewards[0]).toMatchObject({ grossPay: 720500, withholding: 58248, netPay: 662252 });
    const saved = buildMonthlySnapshot(month, 1, "a".repeat(64), input, results, source.closings,
      "accounting-user", "2026-10-01T00:00:00Z");
    expect(saved.calculationVersion).toBe(MONTHLY_CALCULATION_VERSION);
    expect(normalizeMonthlyAccountingSnapshot(saved, month, 1)?.castRewards).toEqual(results.castRewards);
    expect(canFinalizeMonthlyAccounting(source, month, input, true).allowed).toBe(true);
    expect({ source, input }).toEqual(before);
  });

  it.each([58247, 58249, 58248.5, 0])("新計算の源泉税%sは差引支給との足算だけ合っていても読込拒否する", (withholding) => {
    const { snapshot } = salesRateSnapshot(1_210_000);
    const reward = snapshot.castRewards[0];
    reward.withholding = withholding;
    reward.netPay = reward.grossPay - reward.dailyPayment - reward.advancePayment - reward.transportFee - withholding;
    expect(normalizeMonthlyAccountingSnapshot(snapshot, month, 1)).toBeUndefined();
  });

  it.each(["2.50.1", "2.50.0", "2.49.1"])("旧確定%sの手入力税額は保持し、解除後の再計算だけ自動税へ変える", (version) => {
    const { source, input, snapshot } = salesRateSnapshot(1_210_000);
    snapshot.calculationVersion = version;
    delete snapshot.employeePayments;
    const reward = snapshot.castRewards[0];
    reward.withholding = 9123.5;
    reward.netPay = reward.grossPay - 9123.5;
    input.withholdingByCast[reward.id] = 9123.5;
    const before = structuredClone(snapshot);
    const saved = normalizeMonthlyAccountingSnapshot(snapshot, month, 1);
    expect(saved?.castRewards[0]).toEqual(before.castRewards[0]);
    const reopened = calculateMonthlyAccounting(source, month, input);
    expect(reopened.castRewards[0]).toMatchObject({ withholding: 58248, netPay: 662252 });
    expect(snapshot).toEqual(before);
  });

  it("計算不能の総支給額を0税として確定せず、原因を返す", () => {
    const { source, input } = hourlyYenSnapshot();
    source.casts[0].hourlyRates[month] = Number.MAX_SAFE_INTEGER;
    const validation = canFinalizeMonthlyAccounting(source, month, input, true);
    expect(validation.allowed).toBe(false);
    expect(validation.integrityIssues.join("\n")).toContain("源泉");
  });

  it("新版の確定でも体入のみの手入力源泉を丸めず保存・読込する", () => {
    const { source, input } = hourlyYenSnapshot();
    source.casts[0].status = "trial";
    source.closings[0].casts[0].kind = "trial";
    input.withholdingByCast["cast-1"] = 1234.5;
    const results = calculateMonthlyAccounting(source, month, input);
    expect(results.castRewards[0]).toMatchObject({ trialOnly: true, withholding: 1234.5 });
    const snapshot = buildMonthlySnapshot(month, 1, "a".repeat(64), input, results, source.closings,
      "accounting-user", "2026-10-01T00:00:00Z");
    expect(normalizeMonthlyAccountingSnapshot(snapshot, month, 1)?.castRewards).toEqual(results.castRewards);
  });

  it.each([
    [1_210_000, .6, 720_000],
    [2_510_000, .65, 1_625_000],
    [4_010_000, .7, 2_800_000],
    [6_010_000, .75, 4_500_000],
    [8_010_000, .8, 6_400_000],
  ])("控除前売上%sの報酬率%sを紹介者・収支へ連動し、新規確定額%sを読取保持する", (sales, rate, pay) => {
    const { source, input, results, snapshot } = salesRateSnapshot(sales);
    expect(canFinalizeMonthlyAccounting(source, month, input, true).allowed).toBe(true);
    expect(results.castRewards[0]).toMatchObject({ hourlyAndBack: 17_000, liquorCost: 20_000,
      rewardRate: rate, salesRewardBase: sales - 10_000, salesReward: pay,
      adoptedSystem: "salesReward", adoptedReward: pay, beautyAllowance: 500, grossPay: pay + 500,
      withholding: calculateCastWithholding(pay + 500, month), netPay: pay + 500 - calculateCastWithholding(pay + 500, month) });
    expect(results.introducerPayments[0]).toMatchObject({ grossBase: pay + 500,
      grossFee: (pay + 500) / 10, total: (pay + 500) / 10 });
    expect(results.balance.cast).toBe(pay + 500);
    expect(results.balance.introducer).toBe((pay + 500) / 10);
    expect(results.balance.profit).toBe(sales - (pay + 500) - (pay + 500) / 10 - results.expenses.total);
    expect(snapshot.calculationVersion).toBe(MONTHLY_CALCULATION_VERSION);
    const before = structuredClone(snapshot);
    const restored = normalizeMonthlyAccountingSnapshot(JSON.parse(JSON.stringify(snapshot)), month, 1)!;
    expect(restored).toBeDefined();
    expect(restored.castRewards).toEqual(results.castRewards);
    expect(restored.introducerPayments).toEqual(results.introducerPayments);
    expect(restored.balance).toEqual(results.balance);
    expect(snapshot).toEqual(before);
  });

  it.each(["2.46.3", "2.48.0"])("旧計算版%sの控除後率による確定額は同じ入力の再計算結果へ置き換えない", (version) => {
    for (const [sales, oldRate, oldSalesPay, oldAdopted] of [
      [1_210_000, 0, 0, 17_000],
      [2_510_000, .6, 1_500_000, 1_500_000],
    ]) {
      const { source, input, snapshot } = salesRateSnapshot(sales);
      snapshot.calculationVersion = version;
      delete snapshot.employeePayments;
      const reward = snapshot.castRewards[0];
      reward.rewardRate = oldRate;
      reward.salesReward = oldSalesPay;
      reward.adoptedSystem = oldSalesPay > reward.hourlyAndBack ? "salesReward" : "hourlyAndBack";
      reward.adoptedReward = oldAdopted;
      reward.grossPay = oldAdopted + reward.beautyAllowance;
      reward.withholding = 0;
      reward.netPay = reward.grossPay;
      const payment = snapshot.introducerPayments[0];
      payment.grossBase = reward.grossPay;
      payment.grossFee = Math.floor(reward.grossPay / 10);
      payment.total = payment.grossFee;
      snapshot.balance.cast = reward.grossPay;
      snapshot.balance.introducer = payment.total;
      snapshot.balance.totalCosts = snapshot.balance.cast + snapshot.balance.introducer + snapshot.balance.staff
        + snapshot.balance.driver + snapshot.balance.expenses;
      snapshot.balance.profit = snapshot.sales.total - snapshot.balance.totalCosts;
      const before = structuredClone(snapshot);
      const current = calculateMonthlyAccounting(source, month, input);
      expect(current.castRewards[0].adoptedReward).toBeGreaterThan(oldAdopted);
      const restored = normalizeMonthlyAccountingSnapshot(JSON.parse(JSON.stringify(snapshot)), month, 1)!;
      expect(restored).toBeDefined();
      expect(restored.castRewards).toEqual(before.castRewards);
      expect(restored.introducerPayments).toEqual(before.introducerPayments);
      expect(restored.balance).toEqual(before.balance);
      expect(restored.calculationVersion).toBe(version);
      expect(snapshot).toEqual(before);
    }
  });

  it("日別日払い・立替は承認済み原額を丸めず転記し、月額控除と一致させる", () => {
    const { source, input } = hourlyYenSnapshot();
    source.closings[0].casts[0].dailyPayment = 14870.25;
    source.closings[0].casts[0].advancePayment = 87.75;
    source.closings.push(approvedClosing({ id: "day-3", businessDate: "2026-09-03",
      casts: [dailyCast({ dailyPayment: 12.5, advancePayment: 99.5 })] }));
    source.closings.push(approvedClosing({ id: "pending", status: "submitted", businessDate: "2026-09-04",
      casts: [dailyCast({ dailyPayment: 99999, advancePayment: 99999 })] }));
    const before = structuredClone(source);
    const results = calculateMonthlyAccounting(source, month, input);
    const report = results.castSalesReports[0];
    expect(report.days.map(({ dailyPayment, advancePayment }) => ({ dailyPayment, advancePayment })))
      .toEqual([{ dailyPayment: 14870.25, advancePayment: 87.75 }, { dailyPayment: 12.5, advancePayment: 99.5 }]);
    expect(report.totals).toMatchObject({ dailyPayment: 14882.75, advancePayment: 187.25 });
    expect(results.castRewards[0]).toMatchObject({ dailyPayment: 14882.75, advancePayment: 187.25 });
    expect(source).toEqual(before);
  });

  it("同月体入から在籍への集約でも日別支払を移動・再計算しない", () => {
    const trial = cast({ id: "trial-1", status: "trial", convertedToCastId: "cast-1" });
    const member = cast({ convertedFromTrialId: "trial-1", hiredAt: "2026-09-03", hourlyRates: { [month]: 50_000 } });
    const source = workspace({ casts: [trial, member], closings: [
      approvedClosing({ casts: [dailyCast({ masterId: trial.id, kind: "trial", dailyPayment: 9001, advancePayment: 123 })] }),
      approvedClosing({ id: "regular-day", businessDate: "2026-09-03",
        casts: [dailyCast({ dailyPayment: 2003, advancePayment: 456 })] }),
    ] });
    const results = calculateMonthlyAccounting(source, month, adjustments());
    expect(results.castSalesReports).toHaveLength(1);
    expect(results.castSalesReports[0]).toMatchObject({ id: member.id,
      totals: { dailyPayment: 11004, advancePayment: 579 } });
    expect(results.castSalesReports[0].days.map((day) => day.dailyPayment)).toEqual([9001, 2003]);
    expect(results.castRewards[0]).toMatchObject({ trialOnly: false, dailyPayment: 11004, advancePayment: 579 });
    expect(results.castRewards[0].withholding).toBeGreaterThan(0);
    const snapshot = buildMonthlySnapshot(month, 1, "a".repeat(64), adjustments(), results, source.closings,
      "accounting-user", "2026-10-01T00:00:00Z");
    expect(normalizeMonthlyAccountingSnapshot(snapshot, month, 1)?.castRewards).toEqual(results.castRewards);
  });

  it("現行確定には0円も明示保存し、後の原本変更から日別・月額を独立させる", () => {
    const { source, snapshot } = hourlyYenSnapshot();
    expect(snapshot.calculationVersion).toBe(MONTHLY_CALCULATION_VERSION);
    expect(snapshot.schemaVersion).toBe(3);
    expect(snapshot.castSalesReports[0].days[0]).toMatchObject({ dailyPayment: 14870, advancePayment: 0 });
    expect(snapshot.castSalesReports[0].totals).toMatchObject({ dailyPayment: 14870, advancePayment: 0 });
    const before = structuredClone(snapshot);
    source.closings[0].casts[0].dailyPayment = 99999;
    source.closings[0].casts[0].advancePayment = 88888;
    const restored = normalizeMonthlyAccountingSnapshot(snapshot, month, 1)!;
    expect(restored.castSalesReports).toEqual(before.castSalesReports);
    expect(restored.castRewards).toEqual(before.castRewards);
    expect(snapshot).toEqual(before);
  });

  it("Firebaseのオブジェクト形式の日別支払も0円・小数原額を保持する", () => {
    const { source, input } = hourlyYenSnapshot();
    source.closings[0].casts[0].dailyPayment = 14870.25;
    source.closings[0].casts[0].advancePayment = 87.75;
    const results = calculateMonthlyAccounting(source, month, input);
    const snapshot = buildMonthlySnapshot(month, 1, "a".repeat(64), input, results, source.closings, "op", "2026-10-01T00:00:00Z");
    const saved = JSON.parse(JSON.stringify(snapshot));
    saved.castSalesReports = { 0: { ...saved.castSalesReports[0], days: { 0: saved.castSalesReports[0].days[0] } } };
    const restored = normalizeMonthlyAccountingSnapshot(saved, month, 1)!;
    expect(restored).toBeDefined();
    expect(restored.castSalesReports[0].days[0]).toMatchObject({ dailyPayment: 14870.25, advancePayment: 87.75 });
    expect(restored.castSalesReports[0].totals).toMatchObject({ dailyPayment: 14870.25, advancePayment: 87.75 });
    expect(restored.castRewards).toEqual(snapshot.castRewards);
  });

  it.each(["2.38.0", "2.37.0", "2.31.0"])("旧確定%sの日別欠損を0円で埋めず、保存月額を保持する", (version) => {
    const { snapshot } = hourlyYenSnapshot();
    snapshot.calculationVersion = version; removeNewExpensesForLegacy(snapshot);
    for (const report of snapshot.castSalesReports) {
      for (const row of [...report.days, report.totals]) {
        delete row.dailyPayment;
        delete row.advancePayment;
      }
    }
    const before = structuredClone(snapshot);
    const restored = normalizeMonthlyAccountingSnapshot(snapshot, month, 1)!;
    expect(restored).toBeDefined();
    expect(restored.castSalesReports[0].days[0]).not.toHaveProperty("dailyPayment");
    expect(restored.castSalesReports[0].totals).not.toHaveProperty("advancePayment");
    expect(restored.castRewards[0].dailyPayment).toBe(14870);
    expect(restored).toEqual(before);
    expect(snapshot).toEqual(before);
  });

  const corruptDailyPayment: Array<[string, (snapshot: MonthlyAccountingSnapshot) => void]> = [
    ["新形式の全内訳欠損", (s) => { for (const row of [...s.castSalesReports[0].days, s.castSalesReports[0].totals]) { delete row.dailyPayment; delete row.advancePayment; } }],
    ["日別片方欠損", (s) => { delete s.castSalesReports[0].days[0].advancePayment; }],
    ["月計欠損", (s) => { delete s.castSalesReports[0].totals.dailyPayment; }],
    ["旧形式の部分欠損", (s) => { s.calculationVersion = "2.38.0"; removeNewExpensesForLegacy(s); delete s.castSalesReports[0].days[0].dailyPayment; }],
    ["負数", (s) => { s.castSalesReports[0].days[0].dailyPayment = -1; }],
    ["NaN", (s) => { s.castSalesReports[0].days[0].advancePayment = NaN; }],
    ["無限値", (s) => { s.castSalesReports[0].days[0].dailyPayment = Infinity; }],
    ["文字列金額", (s) => { s.castSalesReports[0].days[0].dailyPayment = "14870" as unknown as number; }],
    ["null金額", (s) => { s.castSalesReports[0].days[0].advancePayment = null as unknown as number; }],
    ["金額上限超過", (s) => { s.castSalesReports[0].days[0].dailyPayment = Number.MAX_SAFE_INTEGER + 1; }],
    ["日別月額の不一致", (s) => { s.castSalesReports[0].days[0].dailyPayment! += 1; }],
    ["報酬月額の不一致", (s) => { s.castSalesReports[0].days[0].dailyPayment! += 1; s.castSalesReports[0].totals.dailyPayment! += 1; }],
    ["立替報酬月額の不一致", (s) => { s.castSalesReports[0].days[0].advancePayment = 1; s.castSalesReports[0].totals.advancePayment = 1; }],
  ];
  it.each(corruptDailyPayment)("不正な日別支払内訳を拒否する：%s", (_name, corrupt) => {
    const { snapshot } = hourlyYenSnapshot();
    corrupt(snapshot);
    expect(normalizeMonthlyAccountingSnapshot(snapshot, month, 1)).toBeUndefined();
  });

  it("大きな支払額でも1円差を浮動小数誤差として見逃さない", () => {
    const { snapshot } = hourlyYenSnapshot();
    const reward = snapshot.castRewards[0];
    reward.dailyPayment = Number.MAX_SAFE_INTEGER - 10;
    reward.netPay = reward.grossPay - reward.dailyPayment;
    snapshot.castSalesReports[0].days[0].dailyPayment = reward.dailyPayment + 1;
    snapshot.castSalesReports[0].totals.dailyPayment = reward.dailyPayment + 1;
    expect(normalizeMonthlyAccountingSnapshot(snapshot, month, 1)).toBeUndefined();
  });

  it("未確定月は店舗送信原本だけを計算し、廃止済みの編集データを適用しない", () => {
    const { source, input, results } = hourlyYenSnapshot();
    const stored = { ...structuredClone(source), castCorrections: [{
      sourceClosingId: source.closings[0].id, revision: 1, active: true,
      current: { entries: [{ hours: 999, beautyAllowance: 999999 }], products: [] },
    }], castReturnHandoffs: [{ sourceClosingId: source.closings[0].id }] };
    const before = structuredClone(stored);
    expect(calculateMonthlyAccounting(stored, month, input)).toEqual(results);
    expect(canFinalizeMonthlyAccounting(stored, month, input, true))
      .toEqual(canFinalizeMonthlyAccounting(source, month, input, true));
    expect(stored).toEqual(before);
  });

  it("廃止済みの編集データは未確定月の入力ハッシュを変更しない", async () => {
    const { source, input } = hourlyYenSnapshot();
    const stored = { ...source, castCorrections: [{ sourceClosingId: source.closings[0].id,
      revision: 99, active: true, current: { entries: [{ businessDate: "2026-10-01" }] } }] };
    expect(await monthlySourceFingerprint(stored, month, input))
      .toBe(await monthlySourceFingerprint(source, month, input));
    source.closings[0].casts[0].honShimeiSales += 10;
    expect(await monthlySourceFingerprint(source, month, input))
      .not.toBe(await monthlySourceFingerprint(hourlyYenSnapshot().source, month, input));
  });

  it("確定済み月の保存金額は編集撤去後も現在マスタ・原本から再計算しない", () => {
    const { source, input, snapshot } = hourlyYenSnapshot();
    snapshot.calculationVersion = "2.31.0"; removeNewExpensesForLegacy(snapshot);
    const before = structuredClone(snapshot);
    source.casts[0].hourlyRates[month] = 9000;
    source.closings[0].casts[0].honShimeiSales = 2000000;
    expect(calculateMonthlyAccounting(source, month, input).castRewards[0].grossPay)
      .not.toBe(snapshot.castRewards[0].grossPay);
    const restored = normalizeMonthlyAccountingSnapshot(snapshot, month, 1)!;
    expect(restored).toBeDefined();
    expect(restored.castRewards).toEqual(before.castRewards);
    expect(restored.castSalesReports).toEqual(before.castSalesReports);
    expect(restored.introducerPayments).toEqual(before.introducerPayments);
    expect(restored.staffPayroll).toEqual(before.staffPayroll);
    expect(restored.driverPayroll).toEqual(before.driverPayroll);
    expect(restored.balance).toEqual(before.balance);
    expect(snapshot).toEqual(before);
  });

  it("時給だけ1円化し、記録済み支払・現金を変更せず差額を月次に残す", () => {
    const { source, input, results, snapshot } = hourlyYenSnapshot();
    const before = structuredClone(source);
    expect(results.castRewards[0]).toMatchObject({
      hourlyPay: 14875, hourlyAndBack: 14875, adoptedReward: 14875,
      beautyAllowance: 500, grossPay: 15375, dailyPayment: 14870, netPay: 505,
      hourlyByDay: [{ businessDate: "2026-09-02", hours: 4.25, amount: 14875 }],
    });
    expect(results.staffPayroll[0]).toMatchObject({
      hourly: 6404, sales: 301, bottle: 202, gross: 6907, daily: 6400, net: 507,
      hourlyByDay: [{ businessDate: "2026-09-02", hours: 4.25, amount: 6404 }],
    });
    expect(calculateMonthlyAccounting(source, month, input)).toEqual(results);
    expect(source).toEqual(before);
    expect(normalizeMonthlyAccountingSnapshot(snapshot, month, 1)?.castRewards).toEqual(results.castRewards);
    expect(normalizeMonthlyAccountingSnapshot(snapshot, month, 1)?.staffPayroll).toEqual(results.staffPayroll);
  });

  it("スタッフ時給は月度単価を適用して日ごとに1円未満を切り捨てる", () => {
    const closings = ["02", "03"].map((day) => approvedClosing({
      id: `day-${day}`, businessDate: `${month}-${day}`,
      staffWork: [{ staffId: "staff-1", name: "スタッフ", kind: "regular", startTime: "20:00", endTime: "20:15", hours: 0.25, hourlyRate: 1503, dailyPayment: 0 }],
    }));
    const results = calculateMonthlyAccounting(workspace({ staff: [staff({ hourlyRate: 9999, hourlyRates: { [month]: 1503 } })], closings }), month, adjustments());
    expect(results.staffPayroll[0]).toMatchObject({ hourly: 750, gross: 750, net: 750, hourlyByDay: [
      { businessDate: "2026-09-02", hours: 0.25, amount: 375 },
      { businessDate: "2026-09-03", hours: 0.25, amount: 375 },
    ] });
  });

  it("中村の月途中訂正は9月の全勤務へ1400円を適用し、支払済み日払い・現金は保持する", () => {
    const hours = [5.5, 6.5, 6, 6, 6, 6, 6, 6.25];
    const closings = hours.map((worked, index) => approvedClosing({
      id: `day-${index + 1}`, businessDate: `${month}-${String(index + 1).padStart(2, "0")}`,
      staffWork: [{ staffId: "staff-1", name: "中村", kind: "regular", startTime: "20:00", endTime: "02:00",
        hours: worked, hourlyRate: index < 2 ? 1300 : 1400, dailyPayment: index === 0 ? 3000 : 0 }],
    }));
    const member = staff({ name: "中村", hiredAt: "2026-08-01", hourlyRate: 1400 });
    const before = structuredClone(closings);
    const result = calculateStaffPayroll(closings, adjustments(), [member], month)[0];
    expect(result).toMatchObject({ hours: 48.25, hourly: 67550, gross: 67550, daily: 3000, net: 64550 });
    expect(result.hourlySources?.map((source) => source.hourlyRate)).toEqual(hours.map(() => 1400));
    expect(closings).toEqual(before);
    member.hourlyRates = { [month]: 1500 };
    expect(calculateStaffPayroll(closings, adjustments(), [member], month)[0].hourly).toBe(72375);
    expect(closings).toEqual(before);
  });

  it("スタッフは8月以前・体入・マスタ削除時の保存単価を守り、10月は9月月度単価を引き継ぐ", () => {
    const makeClosing = (date: string, kind: "regular" | "trial" = "regular") => approvedClosing({
      businessDate: date,
      staffWork: [{ staffId: "staff-1", name: "スタッフ", kind, startTime: "20:00", endTime: "20:15", hours: .25, hourlyRate: 1303, dailyPayment: 300 }],
    });
    const member = staff({ hiredAt: "2026-08-01", hourlyRate: 1400 });
    expect(calculateStaffPayroll([makeClosing("2026-08-31")], adjustments(), [member], "2026-08")[0].hourly).toBe(325);
    expect(calculateStaffPayroll([makeClosing("2026-09-01", "trial")], adjustments(), [member], month)[0].hourly).toBe(325);
    expect(calculateStaffPayroll([makeClosing("2026-09-01")], adjustments(), [], month)[0].hourly).toBe(325);
    expect(calculateStaffPayroll([makeClosing("2026-10-01")], adjustments(), [member], "2026-10")[0].hourly).toBe(350);
  });

  it("2.25確定のスタッフ適用単価はFirebase配列復元と日額突合を行い、後のマスタ変更から独立する", () => {
    const { snapshot, source } = hourlyYenSnapshot();
    const saved = JSON.parse(JSON.stringify(snapshot));
    saved.staffPayroll[0].hourlySources = { 0: saved.staffPayroll[0].hourlySources[0] };
    source.staff[0].name = "変更後";
    source.staff[0].hourlyRate = 9000;
    expect(normalizeMonthlyAccountingSnapshot(saved, month, 1)?.staffPayroll).toEqual(snapshot.staffPayroll);
    for (const corrupt of [
      (row: MonthlyAccountingSnapshot) => { delete row.staffPayroll[0].hourlySources; },
      (row: MonthlyAccountingSnapshot) => { row.staffPayroll[0].hourlySources![0].hourlyRate += 1; },
      (row: MonthlyAccountingSnapshot) => { row.staffPayroll[0].hourlySources![0].hours += .25; },
      (row: MonthlyAccountingSnapshot) => { row.staffPayroll[0].hourlySources![0].businessDate = "2026-10-02"; },
      (row: MonthlyAccountingSnapshot) => { row.staffPayroll[0].hourlySources!.push({ ...row.staffPayroll[0].hourlySources![0] }); },
    ]) {
      const invalid = structuredClone(snapshot);
      corrupt(invalid);
      expect(normalizeMonthlyAccountingSnapshot(invalid, month, 1)).toBeUndefined();
    }
    const legacy = structuredClone(snapshot);
    legacy.calculationVersion = "2.24.0"; removeNewExpensesForLegacy(legacy);
    delete legacy.staffPayroll[0].hourlySources;
    expect(normalizeMonthlyAccountingSnapshot(legacy, month, 1)?.staffPayroll).toEqual(legacy.staffPayroll);
  });

  it("スタッフ勤務時間の不整合・不正単価は対象者と営業日を警告し、推測で補正せず月次確定を禁止する", () => {
    const closing = approvedClosing({ staffWork: [{ staffId: "staff-1", name: "対象スタッフ", kind: "regular",
      startTime: "20:00", endTime: "02:00", hours: 5, hourlyRate: 0, dailyPayment: 3000 }] });
    const source = workspace({ closings: [closing] });
    const before = structuredClone(closing);
    const warnings = monthlyAccountingWarnings([closing], [], month);
    expect(warnings.join("\n")).toContain("2026-09-02・対象スタッフ（スタッフID: staff-1）の勤務時間");
    expect(warnings.join("\n")).toContain("適用時給が未設定または不正");
    expect(canFinalizeMonthlyAccounting(source, month, adjustments(), true).allowed).toBe(false);
    expect(closing).toEqual(before);
    closing.staffWork[0].hours = 6;
    const member = staff({ hourlyRates: { [month]: 1400 } });
    expect(monthlyAccountingWarnings([closing], [], month, [member])).toEqual([]);
    closing.staffWork[0].kind = "trial";
    expect(monthlyAccountingWarnings([closing], [], month, [member]).join("\n")).toContain("適用時給");
  });

  it("在籍マスタに対象月の単価がなければ、日次保存単価へ黙って戻さず警告して確定を禁止する", () => {
    const closing = approvedClosing({ staffWork: [{ staffId: "staff-1", name: "月度未設定", kind: "regular",
      startTime: "20:00", endTime: "02:00", hours: 6, hourlyRate: 1500, dailyPayment: 3000 }] });
    const source = workspace({ closings: [closing], staff: [staff({ hourlyRate: 1500, hourlyRates: { "2026-10": 1800 } })] });
    const before = structuredClone(source);
    const result = calculateMonthlyAccounting(source, month, adjustments());
    expect(result.warnings.join("\n")).toContain("月度未設定（スタッフID: staff-1）の適用時給が未設定");
    expect(result.staffPayroll[0].hourlySources![0].hourlyRate).toBe(0);
    expect(result.staffPayroll[0].hourly).not.toBe(9000);
    expect(canFinalizeMonthlyAccounting(source, month, adjustments(), true).allowed).toBe(false);
    expect(source).toEqual(before);
  });

  it("未確定月の在籍時給は月度単価を全日へ適用し、日払いを再計算しない", () => {
    const { source, input } = hourlyYenSnapshot();
    source.closings.push({ ...structuredClone(source.closings[0]), id: "closing-2", businessDate: "2026-09-03", staffWork: [], staffDailyPaymentTotal: 0 });
    source.casts[0].hourlyRates[month] = 4500;
    const before = structuredClone(source);
    const result = calculateMonthlyAccounting(source, month, input).castRewards[0];
    expect(result.hourlyPay).toBe(19125 * 2);
    expect(result.hourlyByDay?.map((day) => day.amount)).toEqual([19125, 19125]);
    expect(result.dailyPayment).toBe(14870 * 2);
    expect(source).toEqual(before);
  });

  it("schema 3は日別時給のFirebaseオブジェクト形式を復元し、保存元を変更しない", () => {
    const { snapshot } = hourlyYenSnapshot();
    const saved = JSON.parse(JSON.stringify(snapshot));
    for (const rows of [saved.castRewards, saved.staffPayroll]) {
      rows[0].hourlyByDay = { 0: rows[0].hourlyByDay[0] };
    }
    const before = structuredClone(saved);
    const restored = normalizeMonthlyAccountingSnapshot(saved, month, 1)!;
    expect(restored.schemaVersion).toBe(3);
    expect(restored.calculationVersion).toBe(MONTHLY_CALCULATION_VERSION);
    expect(restored.castRewards[0].hourlyByDay).toEqual(snapshot.castRewards[0].hourlyByDay);
    expect(restored.staffPayroll[0].hourlyByDay).toEqual(snapshot.staffPayroll[0].hourlyByDay);
    expect(saved).toEqual(before);
  });

  it("明細書用の実適用時給を月次確定へ保存し、旧確定の未保存を推定しない", () => {
    const { snapshot, source, input } = hourlyYenSnapshot();
    expect(snapshot.castRewards[0].appliedHourlyRates).toEqual([source.casts[0].hourlyRates[month]]);
    const saved = JSON.parse(JSON.stringify(snapshot));
    saved.castRewards[0].appliedHourlyRates = { 0: snapshot.castRewards[0].appliedHourlyRates![0] };
    const before = structuredClone(saved);
    source.casts[0].hourlyRates[month] = 9000;
    expect(normalizeMonthlyAccountingSnapshot(saved, month, 1)?.castRewards[0].appliedHourlyRates).toEqual(snapshot.castRewards[0].appliedHourlyRates);
    expect(saved).toEqual(before);
    expect(calculateMonthlyAccounting(source, month, input).castRewards[0].appliedHourlyRates).toEqual([9000]);
    delete saved.castRewards[0].appliedHourlyRates;
    expect(normalizeMonthlyAccountingSnapshot(saved, month, 1)?.castRewards[0].appliedHourlyRates).toBeUndefined();
    for (const rates of [[], [-1], [NaN], [3000, 3000], "3000"]) {
      saved.castRewards[0].appliedHourlyRates = rates;
      expect(normalizeMonthlyAccountingSnapshot(saved, month, 1)).toBeUndefined();
    }
  });

  it("当月内の保存時給が複数ある場合は全適用値を保存し、未承認の単価を混ぜない", () => {
    const source = workspace({ closings: [
      approvedClosing({ id: "one", casts: [dailyCast({ hourlyRate: 3000 })] }),
      approvedClosing({ id: "two", businessDate: "2026-09-03", casts: [dailyCast({ hourlyRate: 4000 })] }),
      approvedClosing({ id: "pending", businessDate: "2026-09-04", status: "submitted", casts: [dailyCast({ hourlyRate: 9000 })] }),
    ] });
    expect(calculateMonthlyAccounting(source, month, adjustments()).castRewards[0].appliedHourlyRates).toEqual([3000, 4000]);
  });

  it("同一人物・同営業日の複数POS勤務も日別合算して確定保存できる", () => {
    const closing = approvedClosing({ casts: [
      dailyCast({ posCastId: "pos-a", hours: 0.25, hourlyRate: 1503 }),
      dailyCast({ posCastId: "pos-b", hours: 0.25, hourlyRate: 1503 }),
    ] });
    const source = workspace({ casts: [cast({ hourlyRates: { [month]: 1503 } })], closings: [closing] });
    const input = adjustments();
    const results = calculateMonthlyAccounting(source, month, input);
    const snapshot = buildMonthlySnapshot(month, 1, "a".repeat(64), input, results, source.closings, "accounting-user", "2026-09-30T23:59:59.000Z");
    expect(snapshot.castRewards[0].hourlyByDay).toEqual([{ businessDate: "2026-09-02", hours: 0.5, amount: 751 }]);
    expect(normalizeMonthlyAccountingSnapshot(snapshot, month, 1)?.castRewards[0].hourlyPay).toBe(751);
  });

  const corruptHourlyDay: Array<[string, (snapshot: MonthlyAccountingSnapshot) => void]> = [
    ["キャスト日額なし", (s) => { delete s.castRewards[0].hourlyByDay; }],
    ["スタッフ日額なし", (s) => { delete s.staffPayroll[0].hourlyByDay; }],
    ["空の日額", (s) => { s.castRewards[0].hourlyByDay = []; }],
    ["重複日付", (s) => { s.castRewards[0].hourlyByDay!.push({ ...s.castRewards[0].hourlyByDay![0] }); }],
    ["他の月", (s) => { s.castRewards[0].hourlyByDay![0].businessDate = "2026-10-02"; }],
    ["存在しない日付", (s) => { s.castRewards[0].hourlyByDay![0].businessDate = "2026-09-31"; }],
    ["売上明細と異なる日付", (s) => { s.castRewards[0].hourlyByDay![0].businessDate = "2026-09-03"; }],
    ["日額合計不一致", (s) => { s.castRewards[0].hourlyByDay![0].amount += 1; }],
    ["1円未満", (s) => { s.castRewards[0].hourlyByDay![0].amount += 0.5; }],
    ["マイナス日額", (s) => { s.staffPayroll[0].hourlyByDay![0].amount = -1; }],
    ["勤務合計不一致", (s) => { s.staffPayroll[0].hourlyByDay![0].hours += 0.25; }],
    ["15分以外", (s) => { s.staffPayroll[0].hourlyByDay![0].hours = 4.1; }],
    ["月間時給に1円未満", (s) => { s.staffPayroll[0].hourly += 0.5; }],
    ["旧計算version", (s) => { s.calculationVersion = "2.19.0"; removeNewExpensesForLegacy(s); }],
  ];
  it.each(corruptHourlyDay)("schema 3の不正な日別時給を拒否する：%s", (_name, corrupt) => {
    const { snapshot } = hourlyYenSnapshot();
    corrupt(snapshot);
    expect(normalizeMonthlyAccountingSnapshot(snapshot, month, 1)).toBeUndefined();
  });


  it.each([
    ["2.50.0", false], ["2.50.1", true], ["2.50.10", true], ["2.51.0", true],
    ["3.0.0", true], ["2.49.99", false], ["1.99.99", false],
    ["2.050.1", false], ["2.50.01", false], ["2.50.1-dev", false], ["", false],
  ])("売上報酬1円計算版の境界 %s → %s", (version, expected) => {
    expect(supportsSalesRewardYenSnapshot(String(version))).toBe(expected);
  });

  it.each([20_001, 20_001.5])("配賦原価%sの基礎端数を保持し、追加売上がある月も1円報酬を確定できる", (cost) => {
    const { source, input } = salesRateSnapshot(1_210_010);
    const row = source.closings[0].casts[0];
    row.honShimeiSales -= 10;
    row.liquorCost = cost;
    row.bottles[0].costAmount = cost;
    input.castInputs = [{ id: "extra-sales", castId: row.masterId, castName: row.name,
      kind: "sales", label: "追加売上", amount: 10, businessDate: source.closings[0].businessDate }];
    const before = structuredClone(source);
    const result = calculateMonthlyAccounting(source, month, input);
    expect(result.castRewards[0]).toMatchObject({
      rewardRate: .6, salesRewardBase: 1_210_010 - cost * .5,
      salesReward: 720_005, adoptedReward: 720_005, adoptedSystem: "salesReward",
    });
    expect(canFinalizeMonthlyAccounting(source, month, input, true).allowed).toBe(true);
    const snapshot = buildMonthlySnapshot(month, 1, "a".repeat(64), input, result, source.closings,
      "accounting-user", "2026-09-30T23:59:59.000Z");
    const saved = JSON.parse(JSON.stringify(snapshot));
    const restored = normalizeMonthlyAccountingSnapshot(saved, month, 1)!;
    expect(restored).toBeDefined();
    expect(restored.castRewards).toEqual(result.castRewards);
    expect(restored.introducerPayments).toEqual(result.introducerPayments);
    expect(restored.balance).toEqual(result.balance);
    expect(saved).toEqual(snapshot);
    expect(source).toEqual(before);
  });

  it.each(["2.48.1", "2.50.0"])("旧確定版%sの売上報酬・基礎は10円単位のまま保持する", (version) => {
    const { snapshot } = salesRateSnapshot(1_210_000);
    snapshot.calculationVersion = version;
    delete snapshot.employeePayments;
    const before = structuredClone(snapshot);
    expect(normalizeMonthlyAccountingSnapshot(snapshot, month, 1)?.castRewards).toEqual(before.castRewards);
    expect(snapshot).toEqual(before);
    for (const key of ["salesRewardBase", "salesReward"] as const) {
      const invalid = structuredClone(snapshot);
      invalid.castRewards[0][key] += 1;
      expect(normalizeMonthlyAccountingSnapshot(invalid, month, 1)).toBeUndefined();
    }
  });

  it.each([-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("新版の売上報酬基礎の不正値%sは保存形式として拒否する", (value) => {
    const { snapshot } = salesRateSnapshot(1_210_000);
    snapshot.castRewards[0].salesRewardBase = value;
    expect(normalizeMonthlyAccountingSnapshot(snapshot, month, 1)).toBeUndefined();
  });

  it.each([-1, .5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("新版の売上報酬の不正値%sは保存形式として拒否する", (value) => {
    const { snapshot } = salesRateSnapshot(1_210_000);
    snapshot.castRewards[0].salesReward = value;
    expect(normalizeMonthlyAccountingSnapshot(snapshot, month, 1)).toBeUndefined();
  });

  it.each(["honShimeiSales", "jonaiExtensionSales", "honShimeiBack", "banaiShimeiBack", "dohanBack", "bottleBack", "drinkBack"] as const)(
    "schema 3でも%sの10円未満は受け付けない", (key) => {
      const { snapshot } = hourlyYenSnapshot();
      snapshot.castRewards[0][key] += 1;
      expect(normalizeMonthlyAccountingSnapshot(snapshot, month, 1)).toBeUndefined();
    },
  );

  it.each([1, 2] as const)("schema %sで確定済みの旧時給・日払い・差引額は再計算しない", (schemaVersion) => {
    const { snapshot } = hourlyYenSnapshot();
    snapshot.schemaVersion = schemaVersion;
    snapshot.calculationVersion = schemaVersion === 1 ? "2.12.0" : "2.19.0"; removeNewExpensesForLegacy(snapshot);
    const reward = snapshot.castRewards[0];
    Object.assign(reward, { hourlyPay: 14870, hourlyAndBack: 14870, adoptedReward: 14870, grossPay: 15370, netPay: 500 });
    const payroll = snapshot.staffPayroll[0];
    Object.assign(payroll, { hourly: 6400, gross: 6903, net: 503 });
    delete reward.hourlyByDay;
    delete payroll.hourlyByDay;
    snapshot.balance.cast -= 5;
    snapshot.balance.staff -= 4;
    snapshot.balance.totalCosts -= 9;
    snapshot.balance.profit += 9;
    const before = structuredClone(snapshot);
    const restored = normalizeMonthlyAccountingSnapshot(snapshot, month, 1)!;
    expect(restored).toBeDefined();
    expect(restored.castRewards).toEqual(before.castRewards);
    expect(restored.staffPayroll).toEqual(before.staffPayroll);
    expect(restored.balance).toEqual(before.balance);
    expect(snapshot).toEqual(before);
  });

  it("紹介者報酬は場内延長を含めず、本指名基準・原価引き・総支給を1円単位で算出する", () => {
    const baseReward = {
      id: "cast-1",
      name: "花子",
      advisoryDays: 2,
      honShimeiSales: 1_234_500,
      jonaiExtensionSales: 9_999_900,
      honShimeiLiquorCost: 4_321,
      grossPay: 1_111_111,
      introducer: {
        id: "introducer-1",
        name: "紹介者A",
        feeType: "sales10",
        attendanceAdvisoryEnabled: true,
        attendanceAdvisoryFee: 333,
        entryAdvisoryFee: 0,
      },
    } as CastReward;
    const payment = (feeType: NonNullable<CastReward["introducer"]>["feeType"]) =>
      calculateIntroducerPayments([{
        ...baseReward,
        introducer: { ...baseReward.introducer!, feeType },
      }], workspace(), month)[0];

    expect(payment("sales10")).toMatchObject({
      id: "introducer-1_cast-1",
      introducerId: "introducer-1",
      castId: "cast-1",
      salesBase: 1_234_500,
      salesFee: 123_450,
      grossFee: 111_111,
      attendanceAdvisory: 666,
      total: 124_116,
    });
    expect(payment("netSales10")).toMatchObject({
      salesBase: 1_230_179,
      salesFee: 123_017,
      total: 123_683,
    });
    expect(payment("gross10")).toMatchObject({ grossBase: 1_111_111, grossFee: 111_111, total: 111_777 });
    expect(payment("higherSalesGross10")).toMatchObject({ adopted: "売上10%", total: 124_116 });
    expect(payment("higherNetSalesGross10")).toMatchObject({ adopted: "酒代原価引き売上10%", total: 123_683 });
  });

  it("入店時イベントと日次条件が違う場合は最後に保存された日次条件を月全体へ適用する", () => {
    const currentCast = cast({
      introducerId: "introducer-a",
      entryAdvisoryFee: 30_000,
    });
    const entryEvent: IntroducerEntryEvent = {
      id: currentCast.id,
      month,
      hiredAt: currentCast.hiredAt!,
      castId: currentCast.id,
      castName: currentCast.name,
      introducerId: "introducer-a",
      introducerName: "紹介者A",
      feeType: "sales10",
      amount: 30_000,
      createdAt: "2026-09-01T10:00:00.000Z",
      createdBy: "op-user",
      updatedAt: "2026-09-01T10:00:00.000Z",
      updatedBy: "op-user",
    };
    const closing = approvedClosing({
      casts: [dailyCast({
        introducer: {
          id: "introducer-b",
          name: "紹介者B",
          feeType: "gross10",
          attendanceAdvisoryEnabled: true,
          entryAdvisoryEnabled: true,
          attendanceAdvisoryFee: 1_000,
          entryAdvisoryFee: 12_345,
        },
      })],
    });
    const data = {
      ...workspace({
        casts: [currentCast],
        introducers: [
          introducer({ id: "introducer-a", name: "紹介者A" }),
          introducer({ id: "introducer-b", name: "紹介者B", feeType: "gross10" }),
        ],
        closings: [closing],
      }),
      introducerEntryEvents: [entryEvent],
    };

    const result = calculateMonthlyAccounting(data, month, adjustments(), [entryEvent]);
    const finalizeCheck = canFinalizeMonthlyAccounting(data, month, adjustments(), true);

    expect(result.castRewards[0].introducer).toMatchObject({ id: "introducer-b", feeType: "gross10", entryAdvisoryFee: 12_345 });
    expect(result.introducerPayments).toHaveLength(1);
    expect(result.introducerPayments[0]).toMatchObject({
      introducer: "紹介者B",
      feeType: "gross10",
      attendanceAdvisory: 1_000,
      entryAdvisory: 12_345,
    });
    expect(result.warnings.some((warning) => warning.includes("入店時紹介者条件"))).toBe(false);
    expect(finalizeCheck.allowed).toBe(true);
    expect(finalizeCheck.integrityIssues).toEqual([]);
  });

  it("入店月に出勤がなくても保存済み入店顧問料を一回だけ計上する", () => {
    const event: IntroducerEntryEvent = {
      id: "entry-event-1",
      month,
      hiredAt: "2026-09-15",
      castId: "cast-no-attendance",
      castName: "新人キャスト",
      introducerId: "introducer-1",
      introducerName: "紹介者A",
      feeType: "sales10",
      amount: 30_000,
      createdAt: "2026-09-15T10:00:00.000Z",
      createdBy: "op-user",
      updatedAt: "2026-09-15T10:00:00.000Z",
      updatedBy: "op-user",
    };
    const result = calculateMonthlyAccounting(
      workspace({ introducers: [introducer()] }),
      month,
      adjustments(),
      [event, { ...event, id: "duplicate-event" }],
    );

    expect(result.approvedDays).toBe(0);
    expect(result.introducerPayments).toHaveLength(1);
    expect(result.introducerPayments[0]).toMatchObject({
      cast: "新人キャスト",
      id: "introducer-1_cast-no-attendance",
      introducerId: "introducer-1",
      castId: "cast-no-attendance",
      introducer: "紹介者A",
      salesFee: 0,
      attendanceAdvisory: 0,
      entryAdvisory: 30_000,
      total: 30_000,
    });
    expect(result.balance.introducer).toBe(30_000);
  });

  it("キャストマスタで入店顧問料を取り消した後は古い保存イベントを計上しない", () => {
    const currentCast = cast({
      id: "cast-no-fee",
      introducerId: "introducer-1",
      entryAdvisoryFee: 0,
      updatedAt: "2026-09-20T10:00:00.000Z",
    });
    const staleEvent: IntroducerEntryEvent = {
      id: currentCast.id,
      month,
      hiredAt: currentCast.hiredAt!,
      castId: currentCast.id,
      castName: currentCast.name,
      introducerId: "introducer-1",
      introducerName: "紹介者A",
      feeType: "sales10",
      amount: 30_000,
      createdAt: "2026-09-01T10:00:00.000Z",
      createdBy: "op-user",
      updatedAt: "2026-09-01T10:00:00.000Z",
      updatedBy: "op-user",
    };
    const result = calculateMonthlyAccounting(
      workspace({ casts: [currentCast], introducers: [introducer()] }),
      month,
      adjustments(),
      [staleEvent],
    );

    expect(result.introducerPayments).toEqual([]);
    expect(result.balance.introducer).toBe(0);
  });

  it("作成済み入店顧問料は後日の名称変更・紹介者無効化後も当時情報で保持する", () => {
    const currentCast = cast({
      id: "cast-renamed",
      name: "現在のキャスト名",
      introducerId: "introducer-1",
      entryAdvisoryFee: 30_000,
    });
    const event: IntroducerEntryEvent = {
      id: currentCast.id,
      month,
      hiredAt: currentCast.hiredAt!,
      castId: currentCast.id,
      castName: "入店当時のキャスト名",
      introducerId: "introducer-1",
      introducerName: "入店当時の紹介者名",
      feeType: "sales10",
      amount: 30_000,
      createdAt: "2026-09-01T10:00:00.000Z",
      createdBy: "op-user",
      updatedAt: "2026-09-01T10:00:00.000Z",
      updatedBy: "op-user",
    };
    const renamedAndDisabled = introducer({
      id: "introducer-1",
      name: "現在の紹介者名",
      feeType: "gross10",
      entryAdvisoryEnabled: false,
    });

    const result = calculateMonthlyAccounting(
      workspace({ casts: [currentCast], introducers: [renamedAndDisabled] }),
      month,
      adjustments(),
      [event],
    );

    expect(result.introducerPayments).toHaveLength(1);
    expect(result.introducerPayments[0]).toMatchObject({
      cast: "入店当時のキャスト名",
      introducer: "入店当時の紹介者名",
      feeType: "sales10",
      entryAdvisory: 30_000,
      total: 30_000,
    });
  });

  it("派遣キャスト・派遣スタッフ・派遣手数料を経費へ各一回だけ計上する", () => {
    const closing = approvedClosing({
      sales: { cashSales: 60_000, cardSales: 40_000, totalSales: 100_000 },
      expenses: [{ id: "expense-1", category: "supplies", payee: "備品店", amount: 5_000 }],
      dispatchCastPayment: 10_000,
      dispatchStaffPayment: 20_000,
      dispatchFee: 3_000,
      cash: {
        cashSales: 60_000,
        cardSales: 40_000,
        totalSales: 100_000,
        cashFloat: 200_000,
        expenseAndPaymentTotal: 38_000,
        expectedClosingCash: 222_000,
        cashProfit: 22_000,
        actualClosingCash: 222_000,
        difference: 0,
      },
    });
    const result = calculateMonthlyAccounting(
      workspace({ closings: [closing] }),
      month,
      adjustments(),
    );

    expect(result.expenses).toMatchObject({
      dailyExpenseTotal: 5_000,
      dispatchCast: 10_000,
      dispatchStaff: 20_000,
      dispatchFee: 3_000,
      dispatchTotal: 33_000,
      consumptionTax: 3_000,
      total: 41_000,
    });
    expect(result.sales).toEqual({ cash: 60_000, card: 40_000, total: 100_000 });
    expect(result.balance).toMatchObject({
      expenses: 41_000,
      totalCosts: 41_000,
      profit: 59_000,
    });
    expect(result.balance.profit).toBe(result.sales.total - result.balance.totalCosts);
  });

  it("POS決済売上は月次集計でも1円単位の実額を保持する", () => {
    const closing = approvedClosing({
      sales: { cashSales: 60_003, cardSales: 40_004, totalSales: 100_007 },
      cash: {
        cashSales: 60_003,
        cardSales: 40_004,
        totalSales: 100_007,
        cashFloat: 200_000,
        expenseAndPaymentTotal: 0,
        expectedClosingCash: 260_003,
        cashProfit: 60_003,
        actualClosingCash: 260_003,
        difference: 0,
      },
    });

    const result = calculateMonthlyAccounting(workspace({ closings: [closing] }), month, adjustments());

    expect(result.sales).toEqual({ cash: 60_003, card: 40_004, total: 100_007 });
    expect(result.expenses.consumptionTax).toBe(3_000);
    expect(result.balance.profit).toBe(97_007);
  });

  it("酒代納品書の月締め修正・固定経費・カード手数料を収支へ一度ずつ反映する", () => {
    const closing = approvedClosing({
      sales: { cashSales: 60_000, cardSales: 40_000, totalSales: 100_000 },
      liquorDeliveryAmount: 12_000,
    });
    const result = calculateMonthlyAccounting(
      workspace({ closings: [closing] }),
      month,
      adjustments({
        // 日次納品額を月締め後の返品・割引反映額で置き換える。
        liquorDeliveryAmount: 11_000,
        fixedExpenses: [{ id: "rent", account: "家賃", amount: 30_000 }],
        cardFee: 3_000,
      }),
    );

    expect(result.expenses).toMatchObject({
      liquorDelivery: 11_000,
      fixed: 30_000,
      cardFee: 3_000,
      consumptionTax: 3_000,
      total: 47_000,
    });
    expect(result.balance).toMatchObject({ expenses: 47_000, totalCosts: 47_000, profit: 53_000 });
  });

  it("完全削除後のアーカイブ済みキャストを結合して過去報酬を維持する", () => {
    const archived = cast({
      id: "archived-cast",
      name: "退店キャスト",
      status: "departed",
      departedAt: "2026-09-20",
    });
    const closing = approvedClosing({
      casts: [dailyCast({ masterId: archived.id, posCastId: "pos-archived", name: archived.name })],
    });
    const result = calculateMonthlyAccounting(
      { ...workspace({ closings: [closing] }), archivedCasts: [archived] },
      month,
      adjustments(),
    );

    expect(result.castRewards).toHaveLength(1);
    expect(result.castRewards[0]).toMatchObject({
      id: archived.id,
      name: archived.name,
      hours: 4,
      hourlyPay: 12_000,
      grossPay: 12_000,
    });
    expect(result.castSalesReports[0]).toMatchObject({
      id: archived.id,
      name: archived.name,
      attendanceDays: 1,
    });
    expect(result.balance.cast).toBe(12_000);
  });

  it("在籍側マスタが旧版で物理削除済みでも体入側の変換先と同月regular日次を一人へ統合する", () => {
    const trial = cast({
      id: "remaining-trial-cast", status: "trial", hiredAt: undefined, trialDate: "2026-09-05",
      hourlyRates: {}, trialHourlyRate: 1_500, convertedToCastId: "removed-active-cast",
    });
    const trialDay = approvedClosing({
      id: "physical-delete-trial-day", businessDate: "2026-09-05", submittedAtMs: 100,
      casts: [dailyCast({ masterId: trial.id, posCastId: "pos-trial", name: trial.name, kind: "trial", hourlyRate: 1_500 })],
    });
    const regularDay = approvedClosing({
      id: "physical-delete-regular-day", businessDate: "2026-09-12", submittedAtMs: 200,
      casts: [dailyCast({ masterId: "removed-active-cast", posCastId: "pos-regular", name: trial.name, kind: "regular", hourlyRate: 2_000 })],
    });

    const result = calculateMonthlyAccounting(
      workspace({ casts: [trial], closings: [trialDay, regularDay] }),
      month,
      adjustments(),
    );

    expect(result.castRewards).toHaveLength(1);
    expect(result.castRewards[0]).toMatchObject({ id: "removed-active-cast", days: 2, hours: 8, hourlyPay: 14_000 });
    expect(result.castSalesReports).toHaveLength(1);
    expect(result.castSalesReports[0]).toMatchObject({ id: "removed-active-cast", attendanceDays: 2 });
  });

  it("変換先IDの日次がregularでなければ物理削除済み在籍キャストへ誤統合しない", () => {
    const trial = cast({
      id: "source-trial-only", status: "trial", hiredAt: undefined, trialDate: "2026-09-05",
      hourlyRates: {}, trialHourlyRate: 1_500, convertedToCastId: "target-with-trial-only",
    });
    const closing = approvedClosing({
      submittedAtMs: 100,
      casts: [
        dailyCast({ masterId: trial.id, posCastId: "pos-source", name: "体入A", kind: "trial", hourlyRate: 1_500 }),
        dailyCast({ masterId: "target-with-trial-only", posCastId: "pos-target", name: "体入B", kind: "trial", hourlyRate: 1_500 }),
      ],
    });
    const result = calculateMonthlyAccounting(workspace({ casts: [trial], closings: [closing] }), month, adjustments());

    expect(result.castRewards.map((row) => row.id).sort()).toEqual(["source-trial-only", "target-with-trial-only"]);
  });

  it("同月入店後に在籍勤務がまだなくても、体入時の月額手当を引き継ぎ、確定した金額と旧IDの保存値を保つ", () => {
    const trial = staff({ id: "trial", status: "trial", hiredAt: undefined, trialDate: "2026-09-02", trialHourlyRate: 1_500 });
    const day = approvedClosing({
      staffWork: [{ staffId: trial.id, name: trial.name, kind: "trial", startTime: "20:00", endTime: "00:00", hours: 4, hourlyRate: 1_500, dailyPayment: 6_000 }],
      staffDailyPaymentTotal: 6_000,
      cash: { cashSales: 0, cardSales: 0, totalSales: 0, cashFloat: 200_000, expenseAndPaymentTotal: 6_000,
        expectedClosingCash: 194_000, cashProfit: -6_000, actualClosingCash: 194_000, difference: 0 },
    });
    const input = adjustments({ staffSalesAllowance: { trial: 5_000 }, staffBottleAllowance: { trial: 1_000 } });
    const original = structuredClone(input);
    const data = workspace({ staff: [trial], closings: [day], adjustments: [input] });
    const before = calculateMonthlyAccounting(data, month, input);
    const saved = buildMonthlySnapshot(month, 1, "a".repeat(64), input, before, [day], "op", "2026-10-01T00:00:00Z");
    expect(before.staffPayroll).toMatchObject([{ id: trial.id, gross: 12_000, net: 6_000 }]);

    const member = staff({ convertedFromTrialId: trial.id, hiredAt: "2026-09-04" });
    data.staff = [{ ...trial, convertedToStaffId: member.id }, member];
    const after = calculateMonthlyAccounting(data, month, input);
    expect(after.staffPayroll).toMatchObject([{
      id: member.id, hourly: 6_000, sales: 5_000, bottle: 1_000, gross: 12_000, daily: 6_000, net: 6_000,
    }]);
    expect(after.balance.staff).toBe(before.balance.staff);
    expect(canFinalizeMonthlyAccounting(data, month, input, true).allowed).toBe(true);
    expect(normalizeMonthlyAccountingSnapshot(saved, month, 1)?.staffPayroll).toEqual(before.staffPayroll);
    const updated = buildMonthlySnapshot(month, 2, "b".repeat(64), input, after, [day], "op", "2026-10-02T00:00:00Z");
    expect(normalizeMonthlyAccountingSnapshot(updated, month, 2)?.staffPayroll).toEqual(after.staffPayroll);
    expect(input).toEqual(original);
  });

  it("翌月の入店先や同名の別人には体入月の手当を付け替えない", () => {
    const member = staff({ convertedFromTrialId: "trial", hiredAt: "2026-10-02" });
    const other = staff({ id: "other", name: member.name });
    const day = approvedClosing({ staffWork: [
      { staffId: "trial", name: member.name, kind: "trial", startTime: "20:00", endTime: "00:00", hours: 4, hourlyRate: 1_500, dailyPayment: 6_000 },
      { staffId: other.id, name: other.name, kind: "regular", startTime: "20:00", endTime: "00:00", hours: 4, hourlyRate: 2_000, dailyPayment: 0 },
    ] });
    const input = adjustments({ staffSalesAllowance: { trial: 5_000 }, staffBottleAllowance: { other: 1_000 } });
    expect(calculateStaffPayroll([day], input, [member, other], month)).toMatchObject([
      { id: "trial", sales: 5_000, bottle: 0, net: 5_000 },
      { id: other.id, sales: 0, bottle: 1_000, net: 9_000 },
    ]);
  });

  it("同月入店後に在籍側で訂正した項目は0円でも優先し、未入力の手当だけ体入側から引き継ぐ", () => {
    const member = staff({ convertedFromTrialId: "trial", hiredAt: "2026-09-03" });
    const day = approvedClosing({ staffWork: [
      { staffId: "trial", name: member.name, kind: "trial", startTime: "20:00", endTime: "00:00", hours: 4, hourlyRate: 1_500, dailyPayment: 6_000 },
    ] });
    const input = adjustments({ staffSalesAllowance: { trial: 5_000, [member.id]: 0 }, staffBottleAllowance: { trial: 1_000 } });
    const payroll = () => calculateStaffPayroll([day], input, [member], month);
    expect(payroll()).toMatchObject([{ id: member.id, sales: 0, bottle: 1_000, net: 1_000 }]);
    input.staffBottleAllowance[member.id] = 750;
    expect(payroll()).toMatchObject([{ id: member.id, sales: 0, bottle: 750, net: 750 }]);
    input.staffBottleAllowance[member.id] = 0;
    expect(payroll()).toMatchObject([{ id: member.id, sales: 0, bottle: 0, net: 0 }]);
  });

  it("同月に体入から在籍化したスタッフを一人へ統合し体入日払いを控除する", () => {
    const activeStaff = staff({
      id: "active-staff",
      name: "統合スタッフ",
      convertedFromTrialId: "trial-staff",
      hiredAt: "2026-09-10",
      hourlyRate: 2_000,
    });
    const trialDay = approvedClosing({
      id: "trial-day",
      businessDate: "2026-09-05",
      staffWork: [{
        staffId: "trial-staff",
        name: "統合スタッフ",
        kind: "trial",
        startTime: "20:00",
        endTime: "00:00",
        hours: 4,
        hourlyRate: 1_500,
        dailyPayment: 6_000,
      }],
      staffDailyPaymentTotal: 6_000,
    });
    const activeDay = approvedClosing({
      id: "active-day",
      businessDate: "2026-09-12",
      staffWork: [{
        staffId: activeStaff.id,
        name: activeStaff.name,
        kind: "regular",
        startTime: "20:00",
        endTime: "00:00",
        hours: 4,
        hourlyRate: 2_000,
        dailyPayment: 0,
      }],
    });
    const result = calculateMonthlyAccounting(
      workspace({ staff: [activeStaff], closings: [trialDay, activeDay] }),
      month,
      adjustments(),
    );

    expect(result.staffPayroll).toHaveLength(1);
    expect(result.staffPayroll[0]).toEqual({
      id: activeStaff.id,
      name: activeStaff.name,
      hours: 8,
      hourly: 14_000,
      hourlyByDay: [
        { businessDate: "2026-09-05", hours: 4, amount: 6_000 },
        { businessDate: "2026-09-12", hours: 4, amount: 8_000 },
      ],
      hourlySources: [
        { businessDate: "2026-09-05", staffId: "trial-staff", kind: "trial", hours: 4, hourlyRate: 1500 },
        { businessDate: "2026-09-12", staffId: activeStaff.id, kind: "regular", hours: 4, hourlyRate: 2000 },
      ],
      sales: 0,
      bottle: 0,
      gross: 14_000,
      daily: 6_000,
      net: 8_000,
    });
    expect(result.balance.staff).toBe(14_000);
  });

  it("論理削除後もアーカイブ済みスタッフの体入→在籍関係を使って一人へ統合する", () => {
    const archivedActive = staff({
      id: "deleted-active-staff",
      name: "削除済み統合スタッフ",
      convertedFromTrialId: "deleted-trial-staff",
      hiredAt: "2026-09-10",
      deletedAt: "2026-10-01T10:00:00.000Z",
      deletedBy: "op-user",
    });
    const trialDay = approvedClosing({
      id: "deleted-trial-day",
      businessDate: "2026-09-05",
      staffWork: [{ staffId: "deleted-trial-staff", name: archivedActive.name, kind: "trial", startTime: "20:00", endTime: "00:00", hours: 4, hourlyRate: 1_500, dailyPayment: 6_000 }],
      staffDailyPaymentTotal: 6_000,
    });
    const activeDay = approvedClosing({
      id: "deleted-active-day",
      businessDate: "2026-09-12",
      staffWork: [{ staffId: archivedActive.id, name: archivedActive.name, kind: "regular", startTime: "20:00", endTime: "00:00", hours: 4, hourlyRate: 2_000, dailyPayment: 0 }],
    });

    const result = calculateMonthlyAccounting(
      { ...workspace({ closings: [trialDay, activeDay] }), archivedStaff: [archivedActive] },
      month,
      adjustments(),
    );

    expect(result.staffPayroll).toHaveLength(1);
    expect(result.staffPayroll[0]).toMatchObject({ id: archivedActive.id, hours: 8, hourly: 14_000, daily: 6_000, net: 8_000 });
  });

  it("在籍スタッフ側マスタが物理削除済みでも体入側の変換先と同月regular勤務を統合する", () => {
    const trial = staff({
      id: "remaining-trial-staff", status: "trial", hiredAt: undefined, trialDate: "2026-09-05",
      trialHourlyRate: 1_500, convertedToStaffId: "removed-active-staff",
    });
    const trialDay = approvedClosing({
      id: "physical-staff-trial", businessDate: "2026-09-05",
      staffWork: [{ staffId: trial.id, name: trial.name, kind: "trial", startTime: "20:00", endTime: "00:00", hours: 4, hourlyRate: 1_500, dailyPayment: 6_000 }],
    });
    const regularDay = approvedClosing({
      id: "physical-staff-regular", businessDate: "2026-09-12",
      staffWork: [{ staffId: "removed-active-staff", name: trial.name, kind: "regular", startTime: "20:00", endTime: "00:00", hours: 4, hourlyRate: 2_000, dailyPayment: 0 }],
    });
    const result = calculateMonthlyAccounting(
      workspace({ staff: [trial], closings: [trialDay, regularDay] }),
      month,
      adjustments(),
    );

    expect(result.staffPayroll).toHaveLength(1);
    expect(result.staffPayroll[0]).toMatchObject({ id: "removed-active-staff", hours: 8, hourly: 14_000, daily: 6_000, net: 8_000 });
  });

  it("変換先IDの勤務がregularでなければ物理削除済み在籍スタッフへ誤統合しない", () => {
    const trial = staff({
      id: "source-trial-staff", status: "trial", hiredAt: undefined, trialDate: "2026-09-05",
      trialHourlyRate: 1_500, convertedToStaffId: "target-trial-staff",
    });
    const closing = approvedClosing({
      staffWork: [
        { staffId: trial.id, name: "体入スタッフA", kind: "trial", startTime: "20:00", endTime: "00:00", hours: 4, hourlyRate: 1_500, dailyPayment: 6_000 },
        { staffId: "target-trial-staff", name: "体入スタッフB", kind: "trial", startTime: "20:00", endTime: "00:00", hours: 4, hourlyRate: 1_500, dailyPayment: 6_000 },
      ],
    });
    const result = calculateMonthlyAccounting(workspace({ staff: [trial], closings: [closing] }), month, adjustments());

    expect(result.staffPayroll.map((row) => row.id).sort()).toEqual(["source-trial-staff", "target-trial-staff"]);
  });

  it("HTTP LAN環境でもHTTPSと同じ月次fingerprintを算出し、計算元の変更を検出する", async () => {
    const browserCrypto = globalThis.crypto;
    expect(typeof browserCrypto.subtle.digest).toBe("function");
    const source = workspace({ casts: [cast()], staff: [staff()], closings: [approvedClosing()] });
    const original = structuredClone(source);
    const expected = await monthlySourceFingerprint(source, month, adjustments());

    vi.stubGlobal("crypto", { getRandomValues: browserCrypto.getRandomValues.bind(browserCrypto) });

    await expect(monthlySourceFingerprint(source, month, adjustments())).resolves.toBe(expected);
    expect(source).toEqual(original);
    const edited = workspace({ ...source, casts: [cast({ hourlyRates: { [month]: 4_000 } })] });
    expect(await monthlySourceFingerprint(edited, month, adjustments())).not.toBe(expected);
  });

  it("月次ソースの配列順が違っても同じfingerprintを返す", async () => {
    const castA = cast({ id: "cast-a", updatedAt: "2026-09-01T01:00:00.000Z" });
    const castB = cast({ id: "cast-b", name: "春子", updatedAt: "2026-09-02T01:00:00.000Z" });
    const staffA = staff({ id: "staff-a", updatedAt: "2026-09-01T02:00:00.000Z" });
    const staffB = staff({ id: "staff-b", name: "スタッフ二郎", updatedAt: "2026-09-02T02:00:00.000Z" });
    const introA = introducer({ id: "intro-a", updatedAt: "2026-09-01T03:00:00.000Z" });
    const introB = introducer({ id: "intro-b", name: "紹介者B", updatedAt: "2026-09-02T03:00:00.000Z" });
    const closingA = approvedClosing({ id: "closing-a", businessDate: "2026-09-01", updatedAt: "2026-09-02T03:00:00.000Z" });
    const closingB = approvedClosing({ id: "closing-b", businessDate: "2026-09-02", updatedAt: "2026-09-03T03:00:00.000Z" });
    const eventA: IntroducerEntryEvent = {
      id: "event-a", month, hiredAt: "2026-09-01", castId: "cast-a", castName: "花子",
      introducerId: "intro-a", introducerName: "紹介者A", feeType: "sales10", amount: 10_000,
      createdAt: "2026-09-01T00:00:00.000Z", createdBy: "op", updatedAt: "2026-09-01T00:00:00.000Z", updatedBy: "op",
    };
    const eventB = { ...eventA, id: "event-b", castId: "cast-b", castName: "春子", amount: 20_000, updatedAt: "2026-09-02T00:00:00.000Z" };
    const first = workspace({
      casts: [castA, castB],
      staff: [staffA, staffB],
      introducers: [introA, introB],
      closings: [closingA, closingB],
    });
    const second = workspace({
      casts: [castB, castA],
      staff: [staffB, staffA],
      introducers: [introB, introA],
      closings: [closingB, closingA],
    });

    await expect(monthlySourceFingerprint(first, month, adjustments(), [eventA, eventB]))
      .resolves.toBe(await monthlySourceFingerprint(second, month, adjustments(), [eventB, eventA]));
  });

  it("updatedAtが同じでも計算に使うマスタ実値が変わればfingerprintが変わる", async () => {
    const original = workspace({ casts: [cast()] });
    const edited = workspace({ casts: [cast({ hourlyRates: { [month]: 4_000 } })] });

    expect(await monthlySourceFingerprint(original, month, adjustments())).not.toBe(
      await monthlySourceFingerprint(edited, month, adjustments()),
    );
  });

  it("POS商品行のバック対象人数が変われば同じupdatedAtでもfingerprintが変わる", async () => {
    const originalClosing = approvedClosing({
      posSnapshot: {
        transactions: [{
          transactionId: "tx-1",
          items: [{
            itemId: "drink-1",
            category: "castDrink",
            price: 10_000,
            quantity: 1,
            backTargetCastIds: ["p1", "p2", "p3"],
          }],
        }],
      } as unknown as DailyClosing["posSnapshot"],
    });
    const changedClosing = structuredClone(originalClosing);
    changedClosing.posSnapshot.transactions[0].items[0].backTargetCastIds = ["p1", "p2"];

    expect(await monthlySourceFingerprint(workspace({ closings: [originalClosing] }), month, adjustments())).not.toBe(
      await monthlySourceFingerprint(workspace({ closings: [changedClosing] }), month, adjustments()),
    );
  });

  it("欠落した空配列を復元し、不正なsummaryを拒否する", () => {
    const storedWithoutEmptyArrays: Record<string, unknown> = {
      schemaVersion: 1,
      calculationVersion: "2.8.0",
      month,
      revision: 4,
      sourceFingerprint: "f".repeat(64),
      adjustmentsRevision: 1,
      approvedDays: 0,
      expenses: {
        dailyExpenseTotal: 0,
        dispatchCast: 0,
        dispatchStaff: 0,
        dispatchFee: 0,
        dispatchTotal: 0,
        liquorDelivery: 0,
        fixed: 0,
        cardFee: 0,
        total: 0,
      },
      sales: { cash: 0, card: 0, total: 0 },
      balance: { cast: 0, introducer: 0, staff: 0, driver: 0, expenses: 0, totalCosts: 0, profit: 0 },
      createdAt: "2026-09-30T23:59:59.000Z",
      createdBy: "accounting-user",
    };
    const normalized = normalizeMonthlyAccountingSnapshot(storedWithoutEmptyArrays, month, 4);

    expect(normalized).toMatchObject({
      revision: 4,
      castSalesReports: [],
      castRewards: [],
      introducerPayments: [],
      staffPayroll: [],
      driverPayroll: [],
      warnings: [],
      approvedClosings: [],
      expenses: { byCategory: {} },
    });
    expect(normalizeMonthlyAccountingSnapshot({
      ...storedWithoutEmptyArrays,
      sales: { cash: 0, card: 0, total: "不正" },
    }, month, 4)).toBeUndefined();
  });

  it("紹介者支払の人物IDを新規snapshotへ保持し、旧確定snapshotの未保存IDは補完しない", () => {
    const event: IntroducerEntryEvent = {
      id: "cast-no-attendance", month, hiredAt: `${month}-15`, castId: "cast-no-attendance",
      castName: "新人キャスト", introducerId: "introducer-1", introducerName: "紹介者A", feeType: "sales10", amount: 30_001,
      createdAt: "2026-09-15T10:00:00.000Z", createdBy: "op-user", updatedAt: "2026-09-15T10:00:00.000Z", updatedBy: "op-user",
    };
    const input = adjustments();
    const results = calculateMonthlyAccounting(workspace(), month, input, [event]);
    const snapshot = buildMonthlySnapshot(month, 1, "f".repeat(64), input, results, [], "accounting-user", "2026-09-30T23:59:59.000Z");
    const normalized = normalizeMonthlyAccountingSnapshot(snapshot, month, 1);
    expect(normalized?.introducerPayments[0]).toMatchObject({
      id: "introducer-1_cast-no-attendance", introducerId: "introducer-1", castId: "cast-no-attendance", total: 30_001,
    });

    const legacy = structuredClone(snapshot);
    legacy.schemaVersion = 1;
    legacy.calculationVersion = "2.12.0"; removeNewExpensesForLegacy(legacy);
    delete legacy.introducerPayments[0].introducerId;
    delete legacy.introducerPayments[0].castId;
    const before = structuredClone(legacy);
    const normalizedLegacy = normalizeMonthlyAccountingSnapshot(legacy, month, 1);
    expect(normalizedLegacy?.introducerPayments).toEqual(before.introducerPayments);
    expect(normalizedLegacy?.introducerPayments[0]).not.toHaveProperty("introducerId");
    expect(normalizedLegacy?.introducerPayments[0]).not.toHaveProperty("castId");
    expect(legacy).toEqual(before);

    const missingCastId = structuredClone(snapshot);
    delete missingCastId.introducerPayments[0].castId;
    expect(normalizeMonthlyAccountingSnapshot(missingCastId, month, 1)).toBeUndefined();
    const mismatchedId = structuredClone(snapshot);
    mismatchedId.introducerPayments[0].introducerId = "other-introducer";
    expect(normalizeMonthlyAccountingSnapshot(mismatchedId, month, 1)).toBeUndefined();
  });

  it("日次キャスト売上の必須日付が欠落した破損スナップショットを拒否する", async () => {
    const closing = approvedClosing({ casts: [dailyCast()] });
    const source = workspace({ casts: [cast()], closings: [closing] });
    const input = adjustments();
    const results = calculateMonthlyAccounting(source, month, input);
    const snapshot = buildMonthlySnapshot(
      month,
      1,
      await monthlySourceFingerprint(source, month, input),
      input,
      results,
      source.closings,
      "accounting-user",
      "2026-09-30T23:59:59.000Z",
    );
    expect(snapshot.schemaVersion).toBe(MONTHLY_SNAPSHOT_SCHEMA_VERSION);
    expect(snapshot.calculationVersion).toBe(MONTHLY_CALCULATION_VERSION);
    const corrupted = structuredClone(snapshot) as unknown as { castSalesReports: Array<{ days: Array<Record<string, unknown>> }> };
    delete corrupted.castSalesReports[0].days[0].businessDate;

    expect(normalizeMonthlyAccountingSnapshot(corrupted, month, 1)).toBeUndefined();
  });

  it("保存済み商品バックに小数がある破損スナップショットを拒否する", async () => {
    const closing = approvedClosing({ casts: [dailyCast()] });
    const source = workspace({ casts: [cast()], closings: [closing] });
    const input = adjustments();
    const results = calculateMonthlyAccounting(source, month, input);
    const snapshot = buildMonthlySnapshot(
      month,
      1,
      await monthlySourceFingerprint(source, month, input),
      input,
      results,
      source.closings,
      "accounting-user",
      "2026-09-30T23:59:59.000Z",
    );
    const corrupted = structuredClone(snapshot);
    corrupted.castSalesReports[0].days[0].backs.find((row) => row.key === "bottle")!.amount = 0.5;
    corrupted.castSalesReports[0].days[0].backTotal = 0.5;

    expect(normalizeMonthlyAccountingSnapshot(corrupted, month, 1)).toBeUndefined();
  });

  it("schema 2はキャスト売上・バック・報酬の10円未満を拒否し、schema 1の旧確定値は保持する", async () => {
    const closing = approvedClosing({ casts: [dailyCast()] });
    const source = workspace({ casts: [cast()], closings: [closing] });
    const input = adjustments();
    const base = buildMonthlySnapshot(month, 1, await monthlySourceFingerprint(source, month, input), input,
      calculateMonthlyAccounting(source, month, input), source.closings,
      "accounting-user", "2026-09-30T23:59:59.000Z");
    base.schemaVersion = 2;
    base.calculationVersion = "2.19.0"; removeNewExpensesForLegacy(base);

    const oneYenSales = structuredClone(base);
    const salesDay = oneYenSales.castSalesReports[0].days[0];
    const salesTotals = oneYenSales.castSalesReports[0].totals;
    salesDay.honShimeiSales += 1;
    salesDay.totalSales += 1;
    salesTotals.honShimeiSales += 1;
    salesTotals.totalSales += 1;
    oneYenSales.castRewards[0].honShimeiSales += 1;
    expect(normalizeMonthlyAccountingSnapshot(oneYenSales, month, 1)).toBeUndefined();

    const oneYenBack = structuredClone(base);
    for (const report of [oneYenBack.castSalesReports[0].days[0], oneYenBack.castSalesReports[0].totals]) {
      report.backs.find((row) => row.key === "bottle")!.amount += 1;
      report.backTotal += 1;
      report.bottleBackByKind!.keepBottle += 1;
    }
    expect(normalizeMonthlyAccountingSnapshot(oneYenBack, month, 1)).toBeUndefined();

    const oneYenReward = structuredClone(base);
    oneYenReward.castRewards[0].salesRewardBase += 1;
    expect(normalizeMonthlyAccountingSnapshot(oneYenReward, month, 1)).toBeUndefined();

    const legacy = structuredClone(oneYenBack);
    legacy.schemaVersion = 1;
    legacy.calculationVersion = "2.12.0"; removeNewExpensesForLegacy(legacy);
    expect(normalizeMonthlyAccountingSnapshot(legacy, month, 1)).toBeDefined();
  });

  it("schema 2を旧計算versionと組み合わせた不整合snapshotを拒否する", async () => {
    const source = workspace();
    const input = adjustments();
    const snapshot = buildMonthlySnapshot(month, 1, await monthlySourceFingerprint(source, month, input), input,
      calculateMonthlyAccounting(source, month, input), source.closings,
      "accounting-user", "2026-09-30T23:59:59.000Z");
    snapshot.schemaVersion = 2;

    removeNewExpensesForLegacy(snapshot);
    expect(normalizeMonthlyAccountingSnapshot({ ...snapshot, calculationVersion: "2.12.9" }, month, 1)).toBeUndefined();
    // Ver2.13.0で確定済みのschema 2は、過去金額を保持して互換読込する。
    expect(normalizeMonthlyAccountingSnapshot({ ...snapshot, calculationVersion: "2.13.0" }, month, 1)).toBeDefined();
    expect(normalizeMonthlyAccountingSnapshot({ ...snapshot, calculationVersion: "2.13.1" }, month, 1)).toBeDefined();
    expect(normalizeMonthlyAccountingSnapshot({ ...snapshot, calculationVersion: "2.14.0" }, month, 1)).toBeDefined();
    expect(normalizeMonthlyAccountingSnapshot({ ...snapshot, calculationVersion: "3.0.0", employeePayments: { rows: [], dailyTotal: 0, allowanceTotal: 0 }, expenses: { ...snapshot.expenses, accountingExpenseInputs: [], accountingExpenseTotal: 0, consumptionTax: 0, consumptionTaxRate: 3 } }, month, 1)).toBeDefined();
  });

  it("種類別ボトルバックを確定保存し、旧確定データと金額不正を区別する", () => {
    const source = workspace({ casts: [cast()], closings: [approvedClosing({ casts: [dailyCast()] })] });
    const input = adjustments();
    const snapshot = buildMonthlySnapshot(month, 1, "a".repeat(64), input,
      calculateMonthlyAccounting(source, month, input), source.closings,
      "accounting-user", "2026-09-30T23:59:59.000Z");
    const restored = normalizeMonthlyAccountingSnapshot(snapshot, month, 1)!;
    expect(restored.castSalesReports[0].days[0].bottleBackByKind).toEqual({ keepBottle: 0, champagneWine: 0 });
    expect(restored.castSalesReports[0].totals.bottleBackByKind).toEqual({ keepBottle: 0, champagneWine: 0 });

    const legacy = structuredClone(snapshot);
    delete legacy.castSalesReports[0].days[0].bottleBackByKind;
    delete legacy.castSalesReports[0].totals.bottleBackByKind;
    expect(normalizeMonthlyAccountingSnapshot(legacy, month, 1)?.castSalesReports[0].totals.bottleBackByKind).toBeUndefined();
    for (const badValue of [-1, 0.5, 100, NaN]) {
      for (const target of ["day", "total"]) {
        const broken = structuredClone(snapshot);
        const row = target === "day" ? broken.castSalesReports[0].days[0] : broken.castSalesReports[0].totals;
        row.bottleBackByKind!.keepBottle = badValue;
        expect(normalizeMonthlyAccountingSnapshot(broken, month, 1)).toBeUndefined();
      }
    }
  });

  it("体入キャストへ即日支給した美容室手当をキャスト売上の日次表示へ反映する", () => {
    const trial = cast({ id: "trial-cast", status: "trial", hiredAt: undefined, trialDate: "2026-09-02", trialHourlyRate: 1_500 });
    const closing = approvedClosing({
      casts: [dailyCast({ masterId: trial.id, posCastId: "pos-trial", name: trial.name, kind: "trial", hourlyRate: 1_500 })],
      expenses: [{ id: "beauty-trial", category: "beautyTrial", payee: trial.name, personId: trial.id, amount: 2_000 }],
    });

    const result = calculateMonthlyAccounting(workspace({ casts: [trial], closings: [closing] }), month, adjustments());

    expect(result.castSalesReports[0].days[0].beautyAllowance).toBe(2_000);
    expect(result.castSalesReports[0].totals.beautyAllowance).toBe(2_000);
    expect(result.castRewards[0].beautyAllowance).toBe(0);
  });

  it("未分類の旧ボトルが一件でもあれば月次確定を拒否する", () => {
    const legacyClosing = approvedClosing({
      id: "legacy-closing",
      posSnapshot: undefined as unknown as DailyClosing["posSnapshot"],
      casts: [dailyCast({
        bottles: [{
          itemId: "legacy-bottle",
          name: "旧ボトル",
          kind: "champagneWine",
          quantity: 1,
          salesAmount: 30_000,
          costAmount: 10_000,
          specialCost: false,
        }],
        liquorCost: 10_000,
      })],
    });
    const result = canFinalizeMonthlyAccounting(
      workspace({ closings: [legacyClosing] }),
      month,
      adjustments(),
      false,
    );

    expect(result.allowed).toBe(false);
    expect(result.unclassified).toHaveLength(1);
    expect(result.unclassified[0]).toMatchObject({
      closingId: legacyClosing.id,
      businessDate: legacyClosing.businessDate,
      castName: "花子",
    });
    expect(result.unclassified[0].sourceKey).not.toBe("");
  });

  it("同じ営業日の承認済みデータが複数あれば二重計上を警告して月次確定を拒否する", () => {
    const first = approvedClosing({ id: "daily_20260902" });
    const duplicate = approvedClosing({ id: "legacy-duplicate", submissionId: "submission-duplicate", checksum: "b".repeat(64) });
    const result = canFinalizeMonthlyAccounting(
      workspace({ closings: [first, duplicate] }),
      month,
      adjustments(),
      false,
    );

    expect(result.allowed).toBe(false);
    expect(result.integrityIssues).toContain("2026-09-02の承認済み日次データが複数あります。重複データを差し戻してから確定してください。");
    expect(calculateMonthlyAccounting(workspace({ closings: [first, duplicate] }), month, adjustments()).approvedDays).toBe(1);
  });

  it.each([
    ["確認待ち", "submitted"],
    ["差戻し中", "returned"],
    ["店舗編集中（取下げ）", "withdrawn"],
  ] as const)("%sの日次が1件でもあれば月次確定を拒否する", (_label, status) => {
    const unresolved = approvedClosing({ status });
    const result = canFinalizeMonthlyAccounting(
      workspace({ closings: [unresolved] }),
      month,
      adjustments(),
      true,
    );

    expect(result.allowed).toBe(false);
    expect(result.unresolvedDaily).toHaveLength(1);
    expect(result.unresolvedDaily[0].status).toBe(status);
  });

  it("同月の体入日と在籍日では最後に保存された在籍日条件を採用し体入日の売上・バックを統合する", () => {
    const trial = cast({
      id: "trial-cast",
      status: "trial",
      hiredAt: undefined,
      trialDate: "2026-09-01",
      hourlyRates: {},
      trialHourlyRate: 1_500,
      convertedToCastId: "active-cast",
    });
    const active = cast({
      id: "active-cast",
      convertedFromTrialId: trial.id,
      hiredAt: "2026-09-02",
      introducerId: "introducer-1",
      attendanceAdvisoryFee: 500,
    });
    const trialDay = approvedClosing({
      id: "trial-cast-day",
      businessDate: "2026-09-01",
      submittedAt: "2026-09-01T03:00:00.000Z",
      submissionId: "trial-cast-submission",
      casts: [dailyCast({
        masterId: trial.id,
        posCastId: "pos-trial-cast",
        kind: "trial",
        hourlyRate: 1_500,
        honShimeiCount: 1,
        honShimeiSales: 10_000,
        introducer: {
          id: "introducer-1",
          name: "紹介者A",
          feeType: "sales10",
          attendanceAdvisoryEnabled: true,
          attendanceAdvisoryFee: 0,
          entryAdvisoryFee: 0,
        },
      })],
    });
    const activeDay = approvedClosing({
      id: "active-cast-day",
      businessDate: "2026-09-02",
      submittedAt: "2026-09-02T03:00:00.000Z",
      submissionId: "active-cast-submission",
      checksum: "b".repeat(64),
      casts: [dailyCast({
        masterId: active.id,
        posCastId: "pos-active-cast",
        kind: "regular",
        honShimeiCount: 1,
        honShimeiSales: 20_000,
        introducer: {
          id: "introducer-1",
          name: "紹介者A",
          feeType: "sales10",
          attendanceAdvisoryEnabled: true,
          attendanceAdvisoryFee: 500,
          entryAdvisoryFee: 0,
        },
      })],
    });
    const source = workspace({
      casts: [trial, active],
      introducers: [introducer({ attendanceAdvisoryEnabled: true })],
      closings: [trialDay, activeDay],
    });

    const result = calculateMonthlyAccounting(source, month, adjustments());
    const check = canFinalizeMonthlyAccounting(source, month, adjustments(), false);

    expect(result.castRewards).toHaveLength(1);
    expect(result.castRewards[0]).toMatchObject({
      id: active.id,
      days: 2,
      advisoryDays: 1,
      trialOnly: false,
      honShimeiSales: 30_000,
      honShimeiBack: 2_000,
      introducer: { id: "introducer-1", attendanceAdvisoryFee: 500 },
    });
    expect(result.introducerPayments).toHaveLength(1);
    expect(result.introducerPayments[0]).toMatchObject({
      salesBase: 30_000,
      salesFee: 3_000,
      attendanceAdvisory: 500,
      total: 3_500,
    });
    expect(result.warnings.some((issue) => issue.includes("計算方法を確認するまで"))).toBe(false);
    expect(check.allowed).toBe(true);
  });

  it("体入後に同月在籍化して在籍出勤がなくても同じ紹介者の入店顧問料を一回計上する", () => {
    const trial = cast({
      id: "trial-before-hire",
      status: "trial",
      hiredAt: undefined,
      trialDate: "2026-09-01",
      hourlyRates: {},
      trialHourlyRate: 1_500,
      convertedToCastId: "active-after-trial",
      introducerId: "introducer-1",
    });
    const active = cast({
      id: "active-after-trial",
      convertedFromTrialId: trial.id,
      hiredAt: "2026-09-02",
      introducerId: "introducer-1",
      entryAdvisoryFee: 30_000,
    });
    const trialDay = approvedClosing({
      id: "trial-only-day",
      businessDate: "2026-09-01",
      submittedAtMs: 100,
      submissionId: "trial-only-submission",
      casts: [dailyCast({
        masterId: trial.id,
        posCastId: "pos-trial-only",
        kind: "trial",
        hourlyRate: 1_500,
        introducer: {
          id: "introducer-1",
          name: "紹介者A",
          feeType: "sales10",
          attendanceAdvisoryEnabled: false,
          entryAdvisoryEnabled: true,
          attendanceAdvisoryFee: 0,
          entryAdvisoryFee: 0,
        },
      })],
    });
    const entry: IntroducerEntryEvent = {
      id: active.id,
      month,
      hiredAt: active.hiredAt!,
      castId: active.id,
      castName: active.name,
      introducerId: "introducer-1",
      introducerName: "紹介者A",
      feeType: "sales10",
      amount: 30_000,
      createdAt: "2026-09-02T03:00:00.000Z",
      createdBy: "op-user",
      updatedAt: "2026-09-02T03:00:00.000Z",
      updatedBy: "op-user",
    };
    const result = calculateMonthlyAccounting(
      workspace({ casts: [trial, active], introducers: [introducer()], closings: [trialDay] }),
      month,
      adjustments(),
      [entry],
    );

    expect(result.castRewards).toHaveLength(1);
    expect(result.castRewards[0]).toMatchObject({ id: active.id, advisoryDays: 0, trialOnly: false });
    expect(result.introducerPayments).toHaveLength(1);
    expect(result.introducerPayments[0]).toMatchObject({
      introducer: "紹介者A",
      entryAdvisory: 30_000,
      total: 30_000,
    });

    const differentActive = {
      ...active,
      introducerId: "introducer-2",
      updatedAt: "2026-09-02T04:00:00.000Z",
    };
    const differentEntry = {
      ...entry,
      introducerId: "introducer-2",
      introducerName: "紹介者B",
    };
    const conflict = canFinalizeMonthlyAccounting(
      workspace({
        casts: [trial, differentActive],
        introducers: [introducer(), introducer({ id: "introducer-2", name: "紹介者B" })],
        closings: [trialDay],
      }),
      month,
      adjustments(),
      false,
      [differentEntry],
    );
    expect(conflict.allowed).toBe(false);
    expect(conflict.integrityIssues).toContain("花子は体入日の紹介者（紹介者A）と入店時の紹介者（紹介者B）が異なるため、入店顧問料を確定できません。適用する紹介者を確認してください。");
  });

  it("月途中で紹介者条件が変わった場合は営業日順ではなく最後の保存時刻を月全体へ適用する", () => {
    const first = approvedClosing({
      id: "intro-first",
      businessDate: "2026-09-20",
      submittedAt: "2026-09-20T03:00:00.000Z",
      casts: [dailyCast({ honShimeiSales: 100_000, introducer: { id: "intro-a", name: "紹介者A", feeType: "sales10", attendanceAdvisoryEnabled: true, entryAdvisoryEnabled: false, attendanceAdvisoryFee: 1_000, entryAdvisoryFee: 0 } })],
    });
    const second = approvedClosing({
      id: "intro-second",
      businessDate: "2026-09-03",
      submittedAt: "2026-09-30T03:00:00.000Z",
      casts: [dailyCast({ honShimeiSales: 100_000, introducer: { id: "intro-b", name: "紹介者B", feeType: "gross10", attendanceAdvisoryEnabled: true, entryAdvisoryEnabled: false, attendanceAdvisoryFee: 2_000, entryAdvisoryFee: 0 } })],
    });
    const source = workspace({ casts: [cast()], closings: [second, first] });

    const check = canFinalizeMonthlyAccounting(source, month, adjustments(), false);
    const calculated = calculateMonthlyAccounting(source, month, adjustments());

    expect(check.allowed).toBe(true);
    expect(check.integrityIssues).toEqual([]);
    expect(calculated.castRewards[0].introducer).toMatchObject({ id: "intro-b", feeType: "gross10", attendanceAdvisoryFee: 2_000 });
    expect(calculated.introducerPayments[0]).toMatchObject({ introducer: "紹介者B", feeType: "gross10", attendanceAdvisory: 4_000 });
  });

  it("端末時刻ではなくFirebaseサーバー保存時刻で最後の日次条件を選ぶ", () => {
    const olderOnServer = approvedClosing({
      id: "server-old", businessDate: "2026-09-20",
      submittedAt: "2026-09-30T03:00:00.000Z", submittedAtMs: 100,
      casts: [dailyCast({ introducer: {
        id: "intro-a", name: "紹介者A", feeType: "sales10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      } })],
    });
    const newerOnServer = approvedClosing({
      id: "server-new", businessDate: "2026-09-01",
      submittedAt: "2026-09-01T03:00:00.000Z", submittedAtMs: 200,
      casts: [dailyCast({ introducer: {
        id: "intro-b", name: "紹介者B", feeType: "gross10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      } })],
    });
    const source = workspace({ casts: [cast()], closings: [newerOnServer, olderOnServer] });

    expect(calculateMonthlyAccounting(source, month, adjustments()).castRewards[0].introducer)
      .toMatchObject({ id: "intro-b", feeType: "gross10" });
    expect(canFinalizeMonthlyAccounting(source, month, adjustments(), false).allowed).toBe(true);
  });

  it("保存順を復元できない旧日次に紹介者条件差があればupdatedAtで推測せず確定を止める", () => {
    const first = approvedClosing({
      id: "legacy-first", businessDate: "2026-09-01", submittedAt: undefined,
      updatedAt: "2026-09-30T03:00:00.000Z",
      casts: [dailyCast({ introducer: {
        id: "intro-a", name: "紹介者A", feeType: "sales10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      } })],
    });
    const second = approvedClosing({
      id: "legacy-second", businessDate: "2026-09-02", submittedAt: undefined,
      updatedAt: "2026-09-02T03:00:00.000Z",
      casts: [dailyCast({ introducer: {
        id: "intro-b", name: "紹介者B", feeType: "gross10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      } })],
    });

    const check = canFinalizeMonthlyAccounting(
      workspace({ casts: [cast()], closings: [first, second] }),
      month,
      adjustments(),
      false,
    );
    expect(check.allowed).toBe(false);
    expect(check.integrityIssues.some((issue) => issue.includes("旧日次に店舗保存順がない"))).toBe(true);
  });

  it("同一サーバー保存時刻の日次条件が競合する場合は確定を止める", () => {
    const first = approvedClosing({
      id: "same-ms-a", businessDate: "2026-09-01", submittedAtMs: 500,
      casts: [dailyCast({ introducer: {
        id: "intro-a", name: "紹介者A", feeType: "sales10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      } })],
    });
    const second = approvedClosing({
      id: "same-ms-b", businessDate: "2026-09-02", submittedAtMs: 500,
      casts: [dailyCast({ introducer: {
        id: "intro-b", name: "紹介者B", feeType: "gross10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      } })],
    });

    const check = canFinalizeMonthlyAccounting(
      workspace({ casts: [cast()], closings: [first, second] }),
      month,
      adjustments(),
      false,
    );
    expect(check.allowed).toBe(false);
    expect(check.integrityIssues.some((issue) => issue.includes("同じ店舗保存時刻で競合"))).toBe(true);
  });

  it("同月入店者は通常日より後に再保存された体入日の紹介者条件を採用する", () => {
    const trial = cast({
      id: "trial-1", status: "trial", hiredAt: undefined, trialDate: "2026-09-01",
      hourlyRates: {}, trialHourlyRate: 2_000, convertedToCastId: "active-1",
    });
    const active = cast({
      id: "active-1", hiredAt: "2026-09-05", convertedFromTrialId: trial.id,
    });
    const regularDay = approvedClosing({
      id: "regular-day", businessDate: "2026-09-10", submittedAt: "2026-09-10T03:00:00.000Z",
      casts: [dailyCast({ masterId: active.id, kind: "regular", introducer: {
        id: "intro-a", name: "紹介者A", feeType: "sales10", attendanceAdvisoryEnabled: true,
        entryAdvisoryEnabled: false, attendanceAdvisoryFee: 1_000, entryAdvisoryFee: 0,
      } })],
    });
    const resavedTrialDay = approvedClosing({
      id: "trial-day", businessDate: "2026-09-01", submittedAt: "2026-09-20T03:00:00.000Z",
      casts: [dailyCast({ masterId: trial.id, kind: "trial", introducer: {
        id: "intro-b", name: "紹介者B", feeType: "gross10", attendanceAdvisoryEnabled: false,
        entryAdvisoryEnabled: false, attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      } })],
    });
    const result = calculateMonthlyAccounting(
      workspace({ casts: [trial, active], closings: [regularDay, resavedTrialDay] }),
      month,
      adjustments(),
    );

    expect(result.castRewards).toHaveLength(1);
    expect(result.castRewards[0].introducer).toMatchObject({ id: "intro-b", attendanceAdvisoryFee: 0 });
    expect(result.introducerPayments[0]).toMatchObject({ introducer: "紹介者B", attendanceAdvisory: 0 });
  });

  it("紹介者を削除した月は歩合・出勤顧問料・入店顧問料をすべて停止する", () => {
    const member = cast({ introducerId: "introducer-1", attendanceAdvisoryFee: 500, entryAdvisoryFee: 30_000 });
    const entry: IntroducerEntryEvent = {
      id: member.id, month, hiredAt: member.hiredAt!, castId: member.id, castName: member.name,
      introducerId: "introducer-1", introducerName: "紹介者A", feeType: "sales10", amount: 30_000,
      createdAt: "2026-09-01T01:00:00.000Z", createdBy: "op-user",
      updatedAt: "2026-09-01T01:00:00.000Z", updatedBy: "op-user",
    };
    const closing = approvedClosing({
      submittedAt: "2026-09-10T03:00:00.000Z", submittedAtMs: 400,
      casts: [dailyCast({ honShimeiSales: 500_000, introducer: {
        id: "introducer-1", name: "紹介者A", feeType: "sales10", attendanceAdvisoryEnabled: true,
        entryAdvisoryEnabled: true, attendanceAdvisoryFee: 500, entryAdvisoryFee: 30_000,
      } })],
    });
    const deleted = introducerMonthEvent();
    const source = {
      ...workspace({ casts: [member], closings: [closing] }),
      introducerEntryEvents: [entry],
      introducerMonthEvents: [deleted],
    };
    const result = calculateMonthlyAccounting(source, month, adjustments(), [entry]);

    expect(result.castRewards[0].introducer).toBeUndefined();
    expect(result.introducerPayments).toEqual([]);
    expect(result.balance.introducer).toBe(0);
  });

  it("個別イベントが欠落しても削除commitを正本として削除月の紹介者支払を停止する", () => {
    const member = cast({ introducerId: "introducer-1", entryAdvisoryFee: 30_000 });
    const closing = approvedClosing({
      submittedAtMs: 100,
      casts: [dailyCast({ honShimeiSales: 500_000, introducer: {
        id: "introducer-1", name: "紹介者A", feeType: "sales10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: true,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 30_000,
      } })],
    });
    const commit = introducerDeletionCommit();
    const result = calculateMonthlyAccounting(
      workspace({ casts: [member], closings: [closing] }),
      month,
      adjustments(),
      [],
      [],
      [commit],
    );

    expect(result.castRewards[0].introducer).toBeUndefined();
    expect(result.introducerPayments).toEqual([]);
    expect(result.balance.introducer).toBe(0);
  });

  it("削除時の対象者一覧から除外した完全削除済みキャストの過去報酬はcommitで変更しない", () => {
    const archived = cast({ deletedAt: "2026-09-10T03:00:00.000Z", deletedBy: "op-user" });
    const closing = approvedClosing({
      submittedAtMs: 100,
      casts: [dailyCast({ introducer: {
        id: "introducer-1", name: "紹介者A", feeType: "sales10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      } })],
    });
    const source = { ...workspace({ closings: [closing] }), archivedCasts: [archived] };
    const commit = introducerDeletionCommit({ linkedCastIds: [] });
    const result = calculateMonthlyAccounting(source, month, adjustments(), [], [], [commit]);

    expect(result.castRewards[0].introducer).toMatchObject({ id: "introducer-1" });
    expect(result.introducerPayments).toHaveLength(1);
  });

  it("旧版でキャストマスタが物理削除済みでも保存日次と入店eventから当時の入店顧問料を維持する", () => {
    const closing = approvedClosing({
      submittedAtMs: 100,
      casts: [dailyCast({ introducer: {
        id: "introducer-1", name: "紹介者A", feeType: "sales10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: true,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 30_000,
      } })],
    });
    const entry: IntroducerEntryEvent = {
      id: "cast-1", month, hiredAt: "2026-09-01", castId: "cast-1", castName: "花子",
      introducerId: "introducer-1", introducerName: "紹介者A", feeType: "sales10", amount: 30_000,
      createdAt: "2026-09-01T03:00:00.000Z", createdBy: "op-user",
      updatedAt: "2026-09-01T03:00:00.000Z", updatedBy: "op-user",
    };
    const result = calculateMonthlyAccounting(
      workspace({ closings: [closing] }),
      month,
      adjustments(),
      [entry],
      [],
      [introducerDeletionCommit({ linkedCastIds: [] })],
    );

    expect(result.introducerPayments[0]).toMatchObject({ entryAdvisory: 30_000 });
  });

  it("採用月後の紹介者変更で採用月の保存済み入店顧問料を上書きしない", () => {
    const current = cast({
      introducerId: "intro-b", entryAdvisoryFee: 12_000,
      updatedAt: "2026-10-05T03:00:00.000Z",
    });
    const stored: IntroducerEntryEvent = {
      id: current.id, month, hiredAt: "2026-09-01", castId: current.id, castName: current.name,
      introducerId: "intro-a", introducerName: "紹介者A", feeType: "sales10", amount: 30_000,
      createdAt: "2026-09-01T03:00:00.000Z", createdBy: "op-user",
      updatedAt: "2026-09-01T03:00:00.000Z", updatedBy: "op-user",
    };
    const result = calculateMonthlyAccounting(
      workspace({ casts: [current], introducers: [introducer({ id: "intro-b", name: "紹介者B" })] }),
      month,
      adjustments(),
      [stored],
    );

    expect(result.introducerPayments).toHaveLength(1);
    expect(result.introducerPayments[0]).toMatchObject({ introducer: "紹介者A", entryAdvisory: 30_000, total: 30_000 });
  });

  it("現存する紐づきキャストが削除commitの対象一覧から欠落していれば確定を止める", () => {
    const member = cast({ introducerId: "introducer-1" });
    const check = canFinalizeMonthlyAccounting(
      workspace({ casts: [member] }),
      month,
      adjustments(),
      false,
      [],
      [],
      [introducerDeletionCommit({ linkedCastIds: [] })],
    );

    expect(check.allowed).toBe(false);
    expect(check.integrityIssues.some((issue) => issue.includes("対象者一覧から欠落"))).toBe(true);
  });

  it("削除月に紹介者を再設定すると再設定時snapshotを月全体へ遡及適用する", () => {
    const member = cast({ introducerId: "intro-b", attendanceAdvisoryFee: 700, entryAdvisoryFee: 12_000 });
    const closing = approvedClosing({
      submittedAt: "2026-09-10T03:00:00.000Z", submittedAtMs: 400,
      casts: [dailyCast({ honShimeiSales: 500_000, introducer: {
        id: "introducer-1", name: "削除前紹介者", feeType: "sales10", attendanceAdvisoryEnabled: true,
        entryAdvisoryEnabled: true, attendanceAdvisoryFee: 500, entryAdvisoryFee: 30_000,
      } })],
    });
    const reassigned = introducerMonthEvent({
      state: "reassigned", revision: 2, updatedAt: "2026-09-20T03:00:00.000Z", updatedAtMs: Date.parse("2026-09-20T03:00:00.000Z"), updatedBy: "op-user",
      reassignedAt: "2026-09-20T03:00:00.000Z", reassignedAtMs: Date.parse("2026-09-20T03:00:00.000Z"), reassignedBy: "op-user",
      introducer: {
        id: "intro-b", name: "再設定紹介者", feeType: "gross10", attendanceAdvisoryEnabled: true,
        entryAdvisoryEnabled: true, attendanceAdvisoryFee: 700, entryAdvisoryFee: 12_000,
      },
    });
    const source = { ...workspace({ casts: [member], closings: [closing] }), introducerMonthEvents: [reassigned] };
    const result = calculateMonthlyAccounting(
      source,
      month,
      adjustments(),
      [],
      [reassigned],
      [introducerDeletionCommit()],
    );

    expect(result.castRewards[0].introducer).toMatchObject({ id: "intro-b", feeType: "gross10" });
    expect(result.introducerPayments[0]).toMatchObject({
      introducer: "再設定紹介者", feeType: "gross10", attendanceAdvisory: 700, entryAdvisory: 12_000,
    });
  });

  it("削除月より後の紹介者変更は削除月のevent・commit整合性を壊さない", () => {
    const current = cast({
      introducerId: "intro-b",
      updatedAt: "2026-10-05T03:00:00.000Z",
    });
    const deleted = introducerMonthEvent({ updatedAtMs: Date.parse("2026-09-15T03:00:00.000Z") });
    const commit = introducerDeletionCommit();
    const source = workspace({
      casts: [current],
      introducers: [introducer({ id: "intro-b", name: "紹介者B" })],
    });

    const result = calculateMonthlyAccounting(source, month, adjustments(), [], [deleted], [commit]);
    const check = canFinalizeMonthlyAccounting(source, month, adjustments(), false, [], [deleted], [commit]);

    expect(result.introducerPayments).toEqual([]);
    expect(check.allowed).toBe(true);
    expect(check.integrityIssues).toEqual([]);
  });

  it("後月の同一紹介者条件変更は過去月の再設定snapshotを同期漏れにしない", () => {
    const current = cast({
      introducerId: "intro-b", attendanceAdvisoryFee: 900,
      updatedAt: "2026-10-05T03:00:00.000Z",
    });
    const reassigned = introducerMonthEvent({
      state: "reassigned", revision: 2,
      updatedAt: "2026-09-20T03:00:00.000Z", updatedAtMs: Date.parse("2026-09-20T03:00:00.000Z"),
      reassignedAt: "2026-09-20T03:00:00.000Z", reassignedAtMs: Date.parse("2026-09-20T03:00:00.000Z"), reassignedBy: "op-user",
      introducer: {
        id: "intro-b", name: "紹介者B（9月）", feeType: "sales10",
        attendanceAdvisoryEnabled: true, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 500, entryAdvisoryFee: 0,
      },
    });
    const source = workspace({
      casts: [current],
      introducers: [introducer({
        id: "intro-b", name: "紹介者B（10月）", attendanceAdvisoryEnabled: true,
      })],
    });
    const check = canFinalizeMonthlyAccounting(source, month, adjustments(), false, [], [reassigned]);

    expect(check.allowed).toBe(true);
    expect(check.integrityIssues).toEqual([]);
  });

  it("再設定後に同じ紹介者を削除し個別eventが欠落しても新しい削除commitを優先する", () => {
    const member = cast({ introducerId: "intro-b" });
    const reassigned = introducerMonthEvent({
      state: "reassigned", updatedAtMs: 400, reassignedAtMs: 400,
      reassignedAt: "2026-09-10T03:00:00.000Z", reassignedBy: "op-user",
      introducer: {
        id: "intro-b", name: "紹介者B", feeType: "sales10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      },
    });
    const closing = approvedClosing({
      submittedAtMs: 450,
      casts: [dailyCast({ introducer: reassigned.introducer })],
    });
    const commit = introducerDeletionCommit({
      id: "intro-b", introducerId: "intro-b", introducerName: "紹介者B", completedAtMs: 500,
    });
    const source = workspace({ casts: [member], closings: [closing] });
    const result = calculateMonthlyAccounting(source, month, adjustments(), [], [reassigned], [commit]);

    expect(result.castRewards[0].introducer).toBeUndefined();
    expect(result.introducerPayments).toEqual([]);
  });

  it("削除commitと再設定が同じサーバー時刻で競合すれば確定を止める", () => {
    const member = cast({ introducerId: "intro-b" });
    const reassigned = introducerMonthEvent({
      state: "reassigned", updatedAtMs: 500, reassignedAtMs: 500,
      reassignedAt: "2026-09-20T03:00:00.000Z", reassignedBy: "op-user",
      introducer: {
        id: "intro-b", name: "紹介者B", feeType: "sales10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      },
    });
    const check = canFinalizeMonthlyAccounting(
      workspace({ casts: [member], introducers: [introducer({ id: "intro-b", name: "紹介者B" })] }),
      month,
      adjustments(),
      false,
      [],
      [reassigned],
      [introducerDeletionCommit({ id: "intro-b", introducerId: "intro-b", introducerName: "紹介者B", completedAtMs: 500 })],
    );

    expect(check.allowed).toBe(false);
    expect(check.integrityIssues.some((issue) => issue.includes("削除・再設定が同じサーバー時刻で競合"))).toBe(true);
  });

  it("同月に紹介者A削除・B再設定・B削除が続いても古いA削除commitを誤って不整合にしない", () => {
    const member = cast({ introducerId: "intro-b" });
    const latestDeleted = introducerMonthEvent({
      state: "deleted", revision: 3, updatedAtMs: 300,
      deletedIntroducerId: "intro-b", deletedIntroducerName: "紹介者B",
      deletedAt: "2026-09-25T03:00:00.000Z", updatedAt: "2026-09-25T03:00:00.000Z",
    });
    const commitA = introducerDeletionCommit({ completedAtMs: 100 });
    const commitB = introducerDeletionCommit({
      id: "intro-b", introducerId: "intro-b", introducerName: "紹介者B", completedAtMs: 300,
    });
    const check = canFinalizeMonthlyAccounting(
      workspace({ casts: [member] }),
      month,
      adjustments(),
      false,
      [],
      [latestDeleted],
      [commitA, commitB],
    );

    expect(check.allowed).toBe(true);
    expect(check.integrityIssues).toEqual([]);
  });

  it("再設定後に保存した日次があれば、その日次条件と紹介者なしを再設定snapshotより優先する", () => {
    const member = cast({ introducerId: "intro-c" });
    const reassigned = introducerMonthEvent({
      state: "reassigned", revision: 2, updatedAt: "2026-09-20T03:00:00.000Z", updatedBy: "op-user",
      reassignedAt: "2026-09-20T03:00:00.000Z", reassignedBy: "op-user",
      introducer: {
        id: "intro-b", name: "再設定紹介者", feeType: "sales10", attendanceAdvisoryEnabled: true,
        entryAdvisoryEnabled: false, attendanceAdvisoryFee: 700, entryAdvisoryFee: 0,
      },
    });
    const afterReassignment = approvedClosing({
      submittedAt: "2026-09-21T03:00:00.000Z",
      casts: [dailyCast({ honShimeiSales: 100_000, introducer: {
        id: "intro-c", name: "後続日次の紹介者", feeType: "gross10", attendanceAdvisoryEnabled: true,
        entryAdvisoryEnabled: false, attendanceAdvisoryFee: 900, entryAdvisoryFee: 0,
      } })],
    });
    const assignedSource = { ...workspace({ casts: [member], closings: [afterReassignment] }), introducerMonthEvents: [reassigned] };
    const assigned = calculateMonthlyAccounting(assignedSource, month, adjustments());
    expect(assigned.castRewards[0].introducer).toMatchObject({ id: "intro-c", attendanceAdvisoryFee: 900 });
    expect(assigned.introducerPayments[0]).toMatchObject({ introducer: "後続日次の紹介者", attendanceAdvisory: 900 });

    const noIntroducerDay = approvedClosing({
      ...afterReassignment,
      casts: [dailyCast({ honShimeiSales: 100_000, introducer: undefined })],
    });
    const noIntroducer = calculateMonthlyAccounting(
      { ...assignedSource, closings: [noIntroducerDay] },
      month,
      adjustments(),
    );
    expect(noIntroducer.castRewards[0].introducer).toBeUndefined();
    expect(noIntroducer.introducerPayments).toEqual([]);
  });

  it("体入時の削除履歴だけが残る在籍キャストは再設定履歴が同期されるまで確定を止める", () => {
    const trial = cast({
      id: "trial-1", status: "trial", hiredAt: undefined, trialDate: "2026-09-01",
      hourlyRates: {}, trialHourlyRate: 2_000, introducerId: "introducer-1", convertedToCastId: "active-1",
    });
    const active = cast({
      id: "active-1", convertedFromTrialId: trial.id, introducerId: "intro-b",
      attendanceAdvisoryFee: 700, entryAdvisoryFee: 12_000,
    });
    const deletedOnTrial = introducerMonthEvent({
      id: trial.id, castId: trial.id, castName: trial.name, updatedAtMs: 100,
    });
    const introB = introducer({ id: "intro-b", name: "紹介者B" });
    const source = workspace({ casts: [trial, active], introducers: [introB] });

    const missingDirectEvent = canFinalizeMonthlyAccounting(source, month, adjustments(), false, [], [deletedOnTrial]);
    expect(missingDirectEvent.allowed).toBe(false);
    expect(missingDirectEvent.integrityIssues[0]).toContain("再設定履歴が同期されていません");

    const reassignedOnActive = introducerMonthEvent({
      id: active.id, castId: active.id, castName: active.name, sourceCastId: trial.id,
      state: "reassigned", revision: 1,
      reassignedAt: "2026-09-20T03:00:00.000Z", reassignedBy: "op-user",
      updatedAt: "2026-09-20T03:00:00.000Z", updatedAtMs: 200, reassignedAtMs: 200,
      introducer: {
        id: introB.id, name: introB.name, feeType: introB.feeType,
        attendanceAdvisoryEnabled: true, entryAdvisoryEnabled: true,
        attendanceAdvisoryFee: 700, entryAdvisoryFee: 12_000,
      },
    });
    const synchronized = canFinalizeMonthlyAccounting(
      source,
      month,
      adjustments(),
      false,
      [],
      [deletedOnTrial, reassignedOnActive],
    );
    expect(synchronized.allowed).toBe(true);
    expect(synchronized.integrityIssues).toEqual([]);
  });

  it("体入・在籍IDに分かれた履歴はdirect優先にせず最後のサーバー保存イベントを採用する", () => {
    const trial = cast({
      id: "trial-event", status: "trial", hiredAt: undefined, trialDate: "2026-09-01",
      hourlyRates: {}, trialHourlyRate: 2_000, convertedToCastId: "active-event",
    });
    const active = cast({
      id: "active-event", convertedFromTrialId: trial.id, introducerId: "intro-b",
    });
    const oldDirectDeleted = introducerMonthEvent({
      id: active.id, castId: active.id, castName: active.name,
      updatedAt: "2026-09-10T03:00:00.000Z", updatedAtMs: 100,
    });
    const newerTrialReassignment = introducerMonthEvent({
      id: trial.id, castId: trial.id, castName: trial.name,
      state: "reassigned", revision: 2,
      updatedAt: "2026-09-20T03:00:00.000Z", updatedAtMs: 200,
      reassignedAt: "2026-09-20T03:00:00.000Z", reassignedAtMs: 200,
      reassignedBy: "op-user",
      introducer: {
        id: "intro-b", name: "紹介者B", feeType: "sales10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      },
    });
    const closing = approvedClosing({
      submittedAtMs: 50,
      casts: [dailyCast({ masterId: active.id, introducer: undefined })],
    });
    const introB = introducer({ id: "intro-b", name: "紹介者B" });
    const source = workspace({ casts: [trial, active], introducers: [introB], closings: [closing] });
    const result = calculateMonthlyAccounting(
      source,
      month,
      adjustments(),
      [],
      [oldDirectDeleted, newerTrialReassignment],
    );
    const check = canFinalizeMonthlyAccounting(
      source,
      month,
      adjustments(),
      false,
      [],
      [oldDirectDeleted, newerTrialReassignment],
    );

    expect(result.castRewards[0].introducer).toMatchObject({ id: "intro-b" });
    expect(check.allowed).toBe(true);
  });

  it("再設定イベントより後のサーバー保存日次があれば現在マスタとの差より日次条件を優先する", () => {
    const member = cast({ introducerId: "intro-b" });
    const event = introducerMonthEvent({
      state: "reassigned", revision: 2,
      updatedAt: "2026-09-20T03:00:00.000Z", updatedAtMs: 200,
      reassignedAt: "2026-09-20T03:00:00.000Z", reassignedAtMs: 200,
      reassignedBy: "op-user",
      introducer: {
        id: "intro-b", name: "紹介者B", feeType: "sales10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      },
    });
    const laterDaily = approvedClosing({
      submittedAt: "2000-01-01T00:00:00.000Z", submittedAtMs: 300,
      casts: [dailyCast({ introducer: {
        id: "intro-c", name: "紹介者C", feeType: "gross10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      } })],
    });
    const source = workspace({
      casts: [member],
      introducers: [introducer({ id: "intro-b", name: "紹介者B" })],
      closings: [laterDaily],
    });

    const check = canFinalizeMonthlyAccounting(source, month, adjustments(), false, [], [event]);
    const result = calculateMonthlyAccounting(source, month, adjustments(), [], [event]);
    expect(check.allowed).toBe(true);
    expect(result.castRewards[0].introducer).toMatchObject({ id: "intro-c" });
  });

  it("日次と有効イベントが同一サーバー時刻で異なる条件なら確定を止める", () => {
    const member = cast({ introducerId: "intro-b" });
    const event = introducerMonthEvent({
      state: "reassigned", revision: 2, updatedAtMs: 200,
      reassignedAt: "2026-09-20T03:00:00.000Z", reassignedAtMs: 200,
      reassignedBy: "op-user",
      introducer: {
        id: "intro-b", name: "紹介者B", feeType: "sales10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      },
    });
    const closing = approvedClosing({
      submittedAtMs: 200,
      casts: [dailyCast({ introducer: {
        id: "intro-c", name: "紹介者C", feeType: "gross10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      } })],
    });
    const check = canFinalizeMonthlyAccounting(
      workspace({ casts: [member], closings: [closing] }),
      month,
      adjustments(),
      false,
      [],
      [event],
    );

    expect(check.allowed).toBe(false);
    expect(check.integrityIssues.some((issue) => issue.includes("同じサーバー時刻で競合"))).toBe(true);
  });

  it("出勤なし入店者でもaliasイベントが同一サーバー時刻で競合すれば確定を止める", () => {
    const trial = cast({
      id: "trial-no-work", status: "trial", hiredAt: undefined, trialDate: "2026-09-01",
      hourlyRates: {}, trialHourlyRate: 2_000, convertedToCastId: "active-no-work",
    });
    const active = cast({
      id: "active-no-work", convertedFromTrialId: trial.id, introducerId: "intro-b",
    });
    const deleted = introducerMonthEvent({
      id: trial.id, castId: trial.id, castName: trial.name, updatedAtMs: 500,
    });
    const reassigned = introducerMonthEvent({
      id: active.id, castId: active.id, castName: active.name,
      state: "reassigned", updatedAtMs: 500, reassignedAtMs: 500,
      reassignedAt: "2026-09-15T03:00:00.000Z", reassignedBy: "op-user",
      introducer: {
        id: "intro-b", name: "紹介者B", feeType: "sales10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: true,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 12_000,
      },
    });
    const check = canFinalizeMonthlyAccounting(
      workspace({ casts: [trial, active] }),
      month,
      adjustments(),
      false,
      [],
      [deleted, reassigned],
    );

    expect(check.allowed).toBe(false);
    expect(check.integrityIssues.some((issue) => issue.includes("変更履歴が同じサーバー保存時刻で競合"))).toBe(true);
  });

  it("再設定履歴と現在の紹介者IDまたは紹介者マスタが一致しなければ確定を止める", () => {
    const member = cast({ introducerId: "intro-c" });
    const reassigned = introducerMonthEvent({
      state: "reassigned", revision: 2,
      reassignedAt: "2026-09-20T03:00:00.000Z", reassignedBy: "op-user",
      introducer: {
        id: "intro-b", name: "紹介者B", feeType: "sales10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      },
    });
    const mismatch = canFinalizeMonthlyAccounting(
      workspace({ casts: [member], introducers: [introducer({ id: "intro-c" })] }),
      month,
      adjustments(),
      false,
      [],
      [reassigned],
    );
    expect(mismatch.allowed).toBe(false);
    expect(mismatch.integrityIssues[0]).toContain("一致しません");

    const missingMaster = canFinalizeMonthlyAccounting(
      workspace({ casts: [cast({ introducerId: "intro-b" })] }),
      month,
      adjustments(),
      false,
      [],
      [reassigned],
    );
    expect(missingMaster.allowed).toBe(false);
    expect(missingMaster.integrityIssues[0]).toContain("一致しません");
  });

  it("再設定後の日次がないまま同一紹介者の顧問料同期だけ失敗した場合も確定を止める", () => {
    const member = cast({
      introducerId: "intro-b", attendanceAdvisoryFee: 900, entryAdvisoryFee: 15_000,
      updatedAt: "2026-09-21T03:00:00.000Z",
    });
    const introB = introducer({
      id: "intro-b", name: "紹介者B", attendanceAdvisoryEnabled: true, entryAdvisoryEnabled: true,
    });
    const reassigned = introducerMonthEvent({
      state: "reassigned", revision: 2,
      reassignedAt: "2026-09-20T03:00:00.000Z", reassignedBy: "op-user",
      updatedAt: "2026-09-20T03:00:00.000Z",
      introducer: {
        id: introB.id, name: introB.name, feeType: introB.feeType,
        attendanceAdvisoryEnabled: true, entryAdvisoryEnabled: true,
        attendanceAdvisoryFee: 700, entryAdvisoryFee: 12_000,
      },
    });
    const source = workspace({ casts: [member], introducers: [introB] });
    const stale = canFinalizeMonthlyAccounting(source, month, adjustments(), false, [], [reassigned]);
    expect(stale.allowed).toBe(false);
    expect(stale.integrityIssues[0]).toContain("紹介者条件変更");

    const synchronizedWithDifferentKeyOrder: IntroducerMonthEvent = {
      ...reassigned,
      introducer: {
        entryAdvisoryFee: 15_000,
        attendanceAdvisoryFee: 900,
        entryAdvisoryEnabled: true,
        attendanceAdvisoryEnabled: true,
        feeType: introB.feeType,
        name: introB.name,
        id: introB.id,
      },
    };
    const synchronized = canFinalizeMonthlyAccounting(
      source,
      month,
      adjustments(),
      false,
      [],
      [synchronizedWithDifferentKeyOrder],
    );
    expect(synchronized.allowed).toBe(true);

    const laterDaily = approvedClosing({
      submittedAt: "2026-09-22T03:00:00.000Z",
      casts: [dailyCast({ introducer: {
        id: introB.id, name: introB.name, feeType: "gross10",
        attendanceAdvisoryEnabled: true, entryAdvisoryEnabled: true,
        attendanceAdvisoryFee: 800, entryAdvisoryFee: 13_000,
      } })],
    });
    const dailyWins = canFinalizeMonthlyAccounting(
      workspace({ casts: [member], introducers: [introB], closings: [laterDaily] }),
      month,
      adjustments(),
      false,
      [],
      [reassigned],
    );
    expect(dailyWins.allowed).toBe(true);
  });

  it("出勤のない同月入店者も再設定snapshotの入店顧問料を安全に計上する", () => {
    const member = cast({ introducerId: "intro-b", entryAdvisoryFee: 12_000 });
    const reassigned = introducerMonthEvent({
      state: "reassigned", revision: 2,
      reassignedAt: "2026-09-20T03:00:00.000Z", reassignedBy: "op-user",
      introducer: {
        id: "intro-b", name: "紹介者B", feeType: "sales10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: true,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 12_000,
      },
    });
    const result = calculateMonthlyAccounting(
      { ...workspace({ casts: [member] }), introducerMonthEvents: [reassigned] },
      month,
      adjustments(),
    );

    expect(result.introducerPayments).toHaveLength(1);
    expect(result.introducerPayments[0]).toMatchObject({
      introducer: "紹介者B", cast: member.name, entryAdvisory: 12_000, total: 12_000,
    });
  });

  it("紹介者月次イベントを検証し、source fingerprintにも反映する", async () => {
    const deleted = introducerMonthEvent();
    expect(normalizeIntroducerMonthEvent(deleted, month, "cast-1")).toEqual(deleted);
    expect(normalizeIntroducerMonthEvent({ ...deleted, revision: 0 }, month, "cast-1")).toBeUndefined();
    expect(normalizeIntroducerMonthEvent({ ...deleted, deletedAt: "zzz" }, month, "cast-1")).toBeUndefined();
    expect(normalizeIntroducerMonthEvent({ ...deleted, createdAt: "2026-09-31T03:00:00.000Z" }, month, "cast-1")).toBeUndefined();
    expect(normalizeIntroducerMonthEvent({ ...deleted, updatedAt: "2026-09-14T03:00:00.000Z" }, month, "cast-1")).toBeUndefined();
    expect(normalizeIntroducerMonthEvent({ ...deleted, updatedAtMs: -1 }, month, "cast-1")).toBeUndefined();
    expect(normalizeIntroducerMonthEvent({ ...deleted, updatedAtMs: 1.5 }, month, "cast-1")).toBeUndefined();
    expect(() => normalizeIntroducerMonthEvent({ ...deleted, updatedAtMs: Number.MAX_SAFE_INTEGER }, month, "cast-1")).not.toThrow();
    expect(normalizeIntroducerMonthEvent({ ...deleted, updatedAtMs: Number.MAX_SAFE_INTEGER }, month, "cast-1")).toBeUndefined();
    expect(normalizeIntroducerMonthEvent({
      ...deleted,
      updatedAtMs: Date.parse("2026-09-15T03:00:00.000Z"),
    }, month, "cast-1")).toBeDefined();
    expect(normalizeIntroducerMonthEvent({
      ...deleted,
      updatedAtMs: Date.parse("2026-08-15T03:00:00.000Z"),
    }, month, "cast-1")).toBeDefined();
    expect(normalizeIntroducerMonthEvent({
      ...deleted,
      updatedAt: "2026-10-01T03:00:00.000Z",
    }, month, "cast-1")).toBeUndefined();
    expect(normalizeIntroducerMonthEvent({
      ...deleted,
      state: "reassigned",
      introducer: {
        id: "intro-b", name: "紹介者B", feeType: "sales10",
        attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
      },
      reassignedAt: "zzz",
      reassignedBy: "op-user",
    }, month, "cast-1")).toBeUndefined();
    const source = workspace();
    const withoutEvent = await monthlySourceFingerprint(source, month, adjustments(), [], []);
    const withEvent = await monthlySourceFingerprint({ ...source, introducerMonthEvents: [deleted] }, month, adjustments(), []);
    expect(withEvent).not.toBe(withoutEvent);

    const storedCommit = {
      ...introducerDeletionCommit(),
      linkedCastIds: { "cast-1": true },
    };
    expect(normalizeIntroducerDeletionCommit(storedCommit, "introducer-1")).toMatchObject({
      linkedCastIds: ["cast-1"],
    });
    expect(normalizeIntroducerDeletionCommit({ ...storedCommit, completedAt: "zzz" }, "introducer-1")).toBeUndefined();
    expect(normalizeIntroducerDeletionCommit({ ...storedCommit, completedAtMs: -1 }, "introducer-1")).toBeUndefined();
    expect(() => normalizeIntroducerDeletionCommit({ ...storedCommit, deletedAtMs: Number.MAX_SAFE_INTEGER }, "introducer-1")).not.toThrow();
    expect(normalizeIntroducerDeletionCommit({ ...storedCommit, deletedAtMs: Number.MAX_SAFE_INTEGER }, "introducer-1")).toBeUndefined();
    expect(normalizeIntroducerDeletionCommit({ ...storedCommit, linkedCastIds: "cast-1" }, "introducer-1")).toBeUndefined();
    const withCommit = await monthlySourceFingerprint(
      { ...source, introducerDeletionCommits: [introducerDeletionCommit()] },
      month,
      adjustments(),
    );
    expect(withCommit).not.toBe(withoutEvent);
  });
});


describe("入店顧問料の0円訂正履歴", () => {
  it.each(["2026-09-20T03:00:00.000Z", "2026-10-01T03:00:00.000Z"])("%sの訂正後は保存済み日次の旧顧問料だけを除外する", (updatedAt) => {
    const member = cast({ introducerId: "introducer-1", entryAdvisoryFee: 0, convertedFromTrialId: "trial-1", updatedAt });
    const day = approvedClosing({ casts: [dailyCast({ introducer: { id: "introducer-1", name: "紹介者A", feeType: "sales10",
      attendanceAdvisoryEnabled: true, entryAdvisoryEnabled: true, attendanceAdvisoryFee: 500, entryAdvisoryFee: 30000 } })] });
    const data = workspace({ casts: [member], introducers: [introducer()], closings: [day] });
    const entry: IntroducerEntryEvent = { id: member.id, castId: member.id, castName: member.name, month,
      hiredAt: member.hiredAt!, introducerId: "introducer-1", introducerName: "紹介者A", feeType: "sales10", amount: 0,
      createdAt: member.createdAt, createdBy: "op-user", updatedAt, updatedBy: "op-user" };
    const before = calculateMonthlyAccounting(data, month, adjustments()).introducerPayments[0];
    const after = calculateMonthlyAccounting(data, month, adjustments(), [entry]).introducerPayments[0];
    expect(before.entryAdvisory).toBe(30000);
    expect(after).toMatchObject({ entryAdvisory: 0, attendanceAdvisory: before.attendanceAdvisory,
      salesFee: before.salesFee, grossFee: before.grossFee, total: before.total - 30000 });
    expect(day.casts[0].introducer!.entryAdvisoryFee).toBe(30000);
    expect(calculateMonthlyAccounting({ ...data, closings: [] }, month, adjustments(), [entry]).introducerPayments).toEqual([]);
    // 別紹介者の0円履歴は、日次に保存された紹介者の顧問料へ適用しない。
    expect(calculateMonthlyAccounting(data, month, adjustments(), [{ ...entry, introducerId: "other" }])
      .introducerPayments[0].entryAdvisory).toBe(30000);
  });
});

describe("日別送迎を反映した月次確定", () => {
  function transportWorkspace() {
    const source = workspace({ casts: [cast()], closings: [approvedClosing({ casts: [dailyCast({ transportFee: 500 })],
      drivers: [{ driverId: "driver-1", name: "太郎", dailyRate: 10000, dailyPayment: 0 }] })] });
    const inputs = adjustments({ driverRemoteAllowance: { "driver-1": 3000 }, castInputs: [{ id: "legacy-transport", castId: "cast-1", castName: "花子", kind: "transport", label: "旧送迎", amount: 1000 }] });
    source.adjustments = [inputs];
    source.transportMonths = { [month]: { revision: 1,
      casts: { "cast-1": { "2026-09-02": { amount: 2000, legacyInputIds: ["legacy-transport"], attendanceClosingId: "closing-1", attendanceIndex: 0 } } },
      drivers: { "driver-1": { "2026-09-02": { entries: { first: 500, second: 1500 }, attendanceClosingId: "closing-1", attendanceIndex: 0 } } } } };
    return { source, inputs };
  }

  it("新送迎・遠方手当を給与・帳票・損益に同じ値で一度だけ反映する", () => {
    const { source, inputs } = transportWorkspace();
    const result = calculateMonthlyAccounting(source, month, inputs);
    expect(result.castRewards[0].transportFee).toBe(2000);
    expect(result.castSalesReports[0].days[0].transportFee).toBe(2000);
    expect(result.castSalesReports[0].totals.transportFee).toBe(2000);
    expect(result.driverPayroll[0]).toMatchObject({ remote: 5000, gross: 15000 });
    expect(result.balance.driver).toBe(15000);
    expect(result.warnings).toEqual([]);
    expect(inputs.driverRemoteAllowance["driver-1"]).toBe(3000);
    expect(source.closings[0].casts[0].transportFee).toBe(500);
  });

  it("送迎額を確定値として保存し、部分欠損・日別合計不一致・給与不一致を拒否する", () => {
    const { source, inputs } = transportWorkspace();
    const results = calculateMonthlyAccounting(source, month, inputs);
    const snapshot = buildMonthlySnapshot(month, 1, "a".repeat(64), inputs, results, source.closings, "op", "2026-10-01T00:00:00Z");
    expect(normalizeMonthlyAccountingSnapshot(snapshot, month, 1)?.castSalesReports[0].totals.transportFee).toBe(2000);
    for (const field of ["missing", "total", "reward"]) {
      const changed = structuredClone(snapshot);
      if (field === "missing") delete changed.castSalesReports[0].days[0].transportFee;
      if (field === "total") changed.castSalesReports[0].totals.transportFee = 1500;
      if (field === "reward") {
        changed.castRewards[0].transportFee += 500;
        changed.castRewards[0].netPay -= 500;
      }
      expect(normalizeMonthlyAccountingSnapshot(changed, month, 1)).toBeUndefined();
    }
    source.transportMonths![month].casts["cast-1"]["2026-09-02"].amount = 500;
    expect(snapshot.castSalesReports[0].totals.transportFee).toBe(2000);
  });

  it("旧確定に未保存の日別送迎内訳を補完しない", () => {
    const source = workspace({ casts: [cast()], closings: [approvedClosing({ casts: [dailyCast({ transportFee: 500 })] })] });
    const inputs = adjustments();
    const snapshot = buildMonthlySnapshot(month, 1, "a".repeat(64), inputs, calculateMonthlyAccounting(source, month, inputs), source.closings, "op", "2026-10-01T00:00:00Z");
    snapshot.calculationVersion = "2.48.1";
    delete snapshot.employeePayments;
    for (const report of snapshot.castSalesReports) {
      delete report.totals.transportFee;
      for (const day of report.days) delete day.transportFee;
    }
    const restored = normalizeMonthlyAccountingSnapshot(snapshot, month, 1)!;
    expect(restored.castSalesReports[0].totals.transportFee).toBeUndefined();
    expect(restored.castRewards[0].transportFee).toBe(500);
  });

  it("送迎未作成月はUIの未定義値と確定APIの空月で同じハッシュになる", async () => {
    const { source, inputs } = transportWorkspace();
    delete source.transportMonths;
    const uiFingerprint = await monthlySourceFingerprint(source, month, inputs);
    source.transportMonths = { [month]: { revision: 0, casts: {}, drivers: {} } };
    expect(await monthlySourceFingerprint(source, month, inputs)).toBe(uiFingerprint);
  });

  it("送迎編集を確定前の競合検知へ含める", async () => {
    const { source, inputs } = transportWorkspace();
    const before = await monthlySourceFingerprint(source, month, inputs);
    source.transportMonths![month].casts["cast-1"]["2026-09-02"].amount = 500;
    expect(await monthlySourceFingerprint(source, month, inputs)).not.toBe(before);
  });

  it.each(["cast", "driver"])("承認済みでも%s送迎の本人出勤根拠が変わったら月次確定を禁止する", (kind) => {
    const { source, inputs } = transportWorkspace();
    if (kind === "cast") source.transportMonths![month].casts["cast-1"]["2026-09-02"].attendanceIndex = 1;
    else source.transportMonths![month].drivers["driver-1"]["2026-09-02"].attendanceClosingId = "missing";
    const check = canFinalizeMonthlyAccounting(source, month, inputs, true);
    expect(check.allowed).toBe(false);
    expect(check.integrityIssues.some((issue) => issue.includes("出勤変更"))).toBe(true);
  });

  it("削除済み旧追加の無効な出勤日を確定阻害要因として残さない", () => {
    const { source, inputs } = transportWorkspace();
    inputs.castInputs![0].businessDate = "2026-09-03";
    source.transportMonths![month].casts["cast-1"] = {
      "2026-09-03": { amount: 0, legacyInputIds: ["legacy-transport"], attendanceClosingId: "removed-closing", attendanceIndex: 0 },
    };
    const check = canFinalizeMonthlyAccounting(source, month, inputs, true);
    expect(check.integrityIssues).toEqual([]);
    expect(check.allowed).toBe(true);
    expect(calculateMonthlyAccounting(source, month, inputs).castRewards[0].transportFee).toBe(500);
  });

  it("送信後の出勤差戻しがある送迎記録を警告する", () => {
    const { source, inputs } = transportWorkspace();
    source.closings[0].status = "returned";
    const result = calculateMonthlyAccounting(source, month, inputs);
    expect(result.castRewards).toEqual([]);
    expect(result.warnings.some((warning) => warning.includes("送迎記録") && warning.includes("差戻し"))).toBe(true);
  });
});

describe("キャスト月度設定", () => {
  const priorTerms: NonNullable<DailyCast["introducer"]> = {
    id: "intro-a", name: "紹介者A", feeType: "sales10",
    attendanceAdvisoryEnabled: true, attendanceAdvisoryFee: 100, entryAdvisoryFee: 0,
  };
  const selectedTerms: NonNullable<DailyCast["introducer"]> = {
    id: "intro-b", name: "紹介者B", feeType: "gross10",
    attendanceAdvisoryEnabled: true, attendanceAdvisoryFee: 500,
    entryAdvisoryEnabled: true, entryAdvisoryFee: 5_000,
  };

  it("入店取消の勤務判定は営業月を問わず本人IDの承認済み在籍行だけを見る", () => {
    const trial = approvedClosing({ casts: [
      dailyCast({ kind: "trial", masterId: "trial" }),
      dailyCast({ kind: "trial", posCastId: "old-trial-pos" }),
    ] });
    const another = approvedClosing({ casts: [dailyCast({ masterId: "same-name-other-cast" })] });
    const pending = approvedClosing({ status: "submitted", casts: [dailyCast()] });
    const returned = approvedClosing({ status: "returned", returnedFromStatus: "approved", casts: [dailyCast()] });
    const later = approvedClosing({ businessDate: "2026-10-02", casts: [dailyCast()] });
    expect(castHasApprovedRegularWork([trial, another, pending, returned], "cast-1")).toBe(false);
    expect(castHasApprovedRegularWork([trial, another, pending, returned, later], "cast-1")).toBe(true);
  });

  it("入店取消は体入時給・日払いを元IDに保持し、バック・売上報酬・入店顧問料を再計上しない", () => {
    const trial = cast({ id: "trial", status: "trial", hiredAt: undefined, trialDate: "2026-09-01",
      convertedToCastId: "cast-1", hourlyRates: {}, trialHourlyRate: 2_000 });
    const regular = cast({ hiredAt: "2026-09-02", convertedFromTrialId: trial.id,
      introducerId: selectedTerms.id, entryAdvisoryFee: 5_000,
      monthlyIntroducers: { [month]: selectedTerms } });
    const closing = approvedClosing({ businessDate: "2026-09-01", casts: [dailyCast({
      masterId: trial.id, kind: "trial", hours: 4, hourlyRate: 2_000, dailyPayment: 8_000,
      honShimeiCount: 1, honShimeiSales: 1_300_000, introducer: priorTerms,
    })] });
    const source = workspace({ casts: [trial, regular], introducers: [introducer(selectedTerms)], closings: [closing] });
    const entry: IntroducerEntryEvent = {
      id: regular.id, month, castId: regular.id, castName: regular.name, hiredAt: regular.hiredAt!,
      introducerId: selectedTerms.id, introducerName: selectedTerms.name, feeType: selectedTerms.feeType,
      amount: 5_000, createdAt: regular.createdAt, createdBy: "accounting-user",
      updatedAt: regular.updatedAt, updatedBy: "accounting-user",
    };
    const reassigned = introducerMonthEvent({ state: "reassigned", castId: regular.id, introducer: selectedTerms });
    const before = calculateMonthlyAccounting(source, month, adjustments(), [entry], [reassigned]);
    expect(before.castRewards[0]).toMatchObject({ id: regular.id, honShimeiBack: 1_000, salesReward: 780_000 });
    expect(before.introducerPayments[0]).toMatchObject({ introducerId: selectedTerms.id, entryAdvisory: 5_000 });
    const raw = structuredClone({ closings: source.closings, entry, reassigned });

    const restored = { ...trial, convertedToCastId: undefined };
    const cancelled = { ...regular, entryCancelledAt: "2026-10-01T00:00:00Z", deletedAt: "2026-10-01T00:00:00Z" };
    const afterSource = { ...source, casts: [restored], archivedCasts: [cancelled] };
    const after = calculateMonthlyAccounting(afterSource, month, adjustments(), [entry], [reassigned]);
    expect(after.castRewards).toEqual([expect.objectContaining({
      id: trial.id, trialOnly: true, hourlyPay: 8_000, dailyPayment: 8_000, honShimeiBack: 0,
      banaiShimeiBack: 0, dohanBack: 0, bottleBack: 0, drinkBack: 0, salesReward: 0, netPay: 0,
    })]);
    expect(after.castSalesReports[0]).toMatchObject({ id: trial.id, totals: { backTotal: 0, honShimeiSales: 1_300_000 } });
    expect(after.introducerPayments).toEqual([]);
    expect(after.balance.introducer).toBe(0);
    expect(castStatusForMonth(restored, month)).toBe("trial");
    expect(buildCastSalesRankingRoster(after, [restored, cancelled], month).entries).toEqual([]);
    expect(canFinalizeMonthlyAccounting(afterSource, month, adjustments(), false, [entry], [reassigned]).integrityIssues).toEqual([]);
    expect({ closings: source.closings, entry, reassigned }).toEqual(raw);

    // 旧体入マスタが存在しない場合も、取消済み在籍の逆参照で体入報酬を再統合しない。
    const historical = calculateMonthlyAccounting({
      ...source, casts: [], archivedCasts: [{ ...cancelled, monthlyIntroducers: undefined }],
    },
      month, adjustments(), [entry], [reassigned]);
    expect(historical.castRewards[0]).toMatchObject({ id: trial.id, trialOnly: true, honShimeiBack: 0 });
    expect(historical.introducerPayments).toEqual([]);
    expect(castSharedIntroducerMemberForMonth(trial, month, [trial, cancelled])).toBe(trial);

    const reentered = { ...regular, id: "cast-reentered", hiredAt: "2026-09-06" };
    const reentry = calculateMonthlyAccounting({
      ...afterSource, casts: [{ ...restored, convertedToCastId: reentered.id }, reentered],
    }, month, adjustments(), [entry], [reassigned]);
    expect(reentry.castRewards).toEqual([expect.objectContaining({
      id: reentered.id, trialOnly: false, honShimeiBack: 1_000, salesReward: 780_000, dailyPayment: 8_000,
    })]);
    expect(reentry.introducerPayments).toEqual([expect.objectContaining({
      castId: reentered.id, introducerId: selectedTerms.id, entryAdvisory: 5_000,
    })]);
  });

  it("月途中の紹介者変更を承認済みの日次全体へ適用し、紹介者なしで全費目を0円にする", () => {
    const member = cast({ hiredAt: "2026-09-01", introducerId: priorTerms.id });
    const source = workspace({
      casts: [member],
      closings: [
        approvedClosing({ id: "first", businessDate: "2026-09-04",
          casts: [dailyCast({ honShimeiSales: 60_000, introducer: priorTerms })] }),
        approvedClosing({ id: "last", businessDate: "2026-09-24",
          casts: [dailyCast({ honShimeiSales: 40_000, introducer: priorTerms })] }),
      ],
    });
    const calculate = () => calculateMonthlyAccounting(source, month, adjustments());
    expect(calculate().introducerPayments).toEqual([
      expect.objectContaining({ introducerId: priorTerms.id, salesBase: 100_000, total: 10_200 }),
    ]);

    member.monthlyIntroducers = { [month]: { ...selectedTerms, feeType: "sales10" } };
    expect(calculate().introducerPayments).toEqual([
      expect.objectContaining({ introducerId: selectedTerms.id, salesBase: 100_000, salesFee: 10_000,
        attendanceAdvisory: 1_000, entryAdvisory: 5_000, total: 16_000 }),
    ]);

    member.monthlyIntroducers[month] = false;
    const withoutIntroducer = calculate();
    expect(withoutIntroducer.introducerPayments).toEqual([]);
    expect(withoutIntroducer.balance.introducer).toBe(0);
    expect(source.closings.map((day) => day.casts[0].introducer)).toEqual([priorTerms, priorTerms]);
  });

  it("旧マスタや未承認日次と異なっても、最後に保存された承認済み条件を表示と紹介料へ使う", () => {
    const member = cast({ introducerId: selectedTerms.id });
    const newer = approvedClosing({ id: "newer", businessDate: `${month}-01`, submittedAtMs: 300,
      casts: [dailyCast({ introducer: priorTerms })] });
    const older = approvedClosing({ id: "older", businessDate: `${month}-02`, submittedAtMs: 200,
      casts: [dailyCast({ introducer: selectedTerms })] });
    const pending = approvedClosing({ id: "pending", status: "submitted", businessDate: `${month}-03`, submittedAtMs: 400,
      casts: [dailyCast({ introducer: selectedTerms })] });
    const returned = approvedClosing({ id: "returned", status: "returned", businessDate: `${month}-04`, submittedAtMs: 500,
      casts: [dailyCast({ introducer: selectedTerms })] });
    const source = workspace({ casts: [member], introducers: [introducer(selectedTerms)], closings: [newer, older, pending, returned] });
    const displayed = () => castIntroducerForDisplay(member, month, source, month);

    expect(displayed()).toEqual(priorTerms);
    expect(calculateMonthlyAccounting(source, month, adjustments()).introducerPayments[0].introducerId).toBe(priorTerms.id);
    newer.casts[0].introducer = undefined;
    expect(displayed()).toBeUndefined();
    expect(calculateMonthlyAccounting(source, month, adjustments()).introducerPayments).toEqual([]);
    newer.status = "returned";
    older.status = "submitted";
    expect(displayed()?.id).toBe(selectedTerms.id);
    expect(castIntroducerForDisplay(member, month, source, "2026-10")).toBeUndefined();
  });

  it("同月入店した体入・在籍の紹介者表示を統合し、翌月入店では体入月の設定を共有しない", () => {
    const trial = cast({ id: "trial", status: "trial", hiredAt: undefined, trialDate: `${month}-01`, convertedToCastId: "cast-1" });
    const member = cast({ hiredAt: `${month}-02`, convertedFromTrialId: trial.id, introducerId: selectedTerms.id });
    const source = workspace({ casts: [trial, member], introducers: [introducer(selectedTerms)],
      closings: [approvedClosing({ businessDate: `${month}-01`, casts: [dailyCast({ masterId: trial.id, kind: "trial", introducer: priorTerms })] })] });

    expect(castSharedIntroducerMemberForMonth(trial, month, source.casts)).toBe(member);
    expect(castIntroducerForDisplay(member, month, source, month)).toEqual(priorTerms);
    expect(castIntroducerForDisplay(trial, month, source, month)).toEqual(priorTerms);
    member.monthlyIntroducers = { [month]: false };
    expect(castIntroducerForDisplay(trial, month, source, month)).toBeUndefined();
    member.hiredAt = "2026-10-02";
    expect(castSharedIntroducerMemberForMonth(trial, month, source.casts)).toBe(trial);
    expect(castIntroducerForDisplay(trial, month, source, month)).toEqual(priorTerms);
  });

  it("同月入店後も体入の月度時給を体入日に適用し、確定前の給与と紹介料だけを更新する", () => {
    const trial = cast({ id: "trial-cast", status: "trial", hiredAt: undefined, trialDate: "2026-09-01",
      convertedToCastId: "cast-1", hourlyRates: {}, trialHourlyRate: 2_000,
      trialHourlyRates: { "2026-09": 2_500, "2026-10": 3_500 },
      monthlyIntroducers: { [month]: priorTerms } });
    const regular = cast({ hiredAt: "2026-09-02", convertedFromTrialId: trial.id,
      monthlyIntroducers: { [month]: selectedTerms } });
    const trialDay = approvedClosing({ id: "trial-day", businessDate: "2026-09-01",
      casts: [dailyCast({ masterId: trial.id, kind: "trial", hours: 4, hourlyRate: 2_000, dailyPayment: 8_000, introducer: priorTerms })] });
    const regularDay = approvedClosing({ id: "regular-day", businessDate: "2026-09-02",
      casts: [dailyCast({ hours: 4, introducer: undefined })] });
    const source = workspace({ casts: [trial, regular], closings: [trialDay, regularDay] });
    const original = structuredClone(source.closings);

    const result = calculateMonthlyAccounting(source, month, adjustments());

    expect(result.castRewards).toHaveLength(1);
    expect(result.castRewards[0]).toMatchObject({
      id: regular.id, hourlyPay: 22_000, dailyPayment: 8_000, appliedHourlyRates: [2_500, 3_000], introducer: selectedTerms,
    });
    expect(result.introducerPayments[0]).toMatchObject({
      introducerId: selectedTerms.id, attendanceAdvisory: 500, entryAdvisory: 5_000,
    });
    expect(canFinalizeMonthlyAccounting(source, month, adjustments(), false).allowed).toBe(true);
    expect(source.closings).toEqual(original);
    regular.monthlyIntroducers = { [month]: false };
    expect(calculateMonthlyAccounting(source, month, adjustments()).introducerPayments).toEqual([]);
  });

  it("紹介者を翌月に引き継ぎ、マスタ削除はその月以降にだけ適用する", () => {
    const source = workspace({
      casts: [cast({ monthlyIntroducers: { "2026-08": selectedTerms } })],
      closings: [
        approvedClosing({ id: "september", businessDate: "2026-09-01", casts: [dailyCast({ introducer: priorTerms })] }),
        approvedClosing({ id: "october", businessDate: "2026-10-01", casts: [dailyCast({ introducer: priorTerms })] }),
      ],
    });
    const deletion = introducerDeletionCommit({ id: selectedTerms.id, introducerId: selectedTerms.id,
      month: "2026-10", linkedCastIds: [] });
    const september = calculateMonthlyAccounting(source, month, adjustments(), [], [], [deletion]);
    const october = calculateMonthlyAccounting(source, "2026-10", adjustments({ month: "2026-10" }), [], [], [deletion]);

    expect(september.introducerPayments[0]).toMatchObject({ introducerId: selectedTerms.id });
    expect(october.introducerPayments).toEqual([]);
    expect(source.closings[1].casts[0].introducer).toEqual(priorTerms);
  });

  it("出勤がない採用月も月度の入店顧問料を適用し、紹介者なしで旧入店イベントを支払わない", () => {
    const member = cast({ introducerId: priorTerms.id, entryAdvisoryFee: 1_000,
      monthlyIntroducers: { [month]: selectedTerms } });
    const source = workspace({ casts: [member], introducers: [introducer(priorTerms)] });
    const entry: IntroducerEntryEvent = {
      id: member.id, month, castId: member.id, castName: member.name, hiredAt: member.hiredAt!,
      introducerId: priorTerms.id, introducerName: priorTerms.name, feeType: priorTerms.feeType,
      amount: 1_000, createdAt: member.createdAt, createdBy: "accounting-user",
      updatedAt: member.updatedAt, updatedBy: "accounting-user",
    };
    const calculate = () => calculateMonthlyAccounting(source, month, adjustments(), [entry]).introducerPayments;

    expect(calculate()).toEqual([expect.objectContaining({ introducerId: selectedTerms.id, entryAdvisory: 5_000 })]);
    member.monthlyIntroducers = { [month]: false };
    expect(calculate()).toEqual([]);
    member.monthlyIntroducers = undefined;
    expect(calculate()).toEqual([expect.objectContaining({ introducerId: priorTerms.id, entryAdvisory: 1_000 })]);
  });
});

describe("在籍美容室手当の月次統合", () => {
  function beautyData(eligible = true) {
    const closing = approvedClosing({ casts: [dailyCast()] });
    return workspace({ casts: [cast()], closings: [closing], beautyMonths: {
      [month]: { revision: 1, casts: { "cast-1": { [closing.businessDate]: { eligible, attendanceClosingId: closing.id, attendanceIndex: 0, attendancePosCastId: "pos-cast-1" } } } },
    } });
  }

  it("新画面の500円を売上明細・報酬・損益へ一度だけ反映し、日次原本と経費を変更しない", () => {
    const data = beautyData();
    const before = structuredClone(data);
    const result = calculateMonthlyAccounting(data, month, adjustments());
    expect(result.castSalesReports[0].days[0].beautyAllowance).toBe(500);
    expect(result.castSalesReports[0].totals.beautyAllowance).toBe(500);
    expect(result.castRewards[0]).toMatchObject({ beautyAllowance: 500, grossPay: 12500, netPay: 12500 });
    expect(result.balance.cast).toBe(12500);
    expect(result.expenses.dailyExpenseTotal).toBe(0);
    expect(canFinalizeMonthlyAccounting(data, month, adjustments(), true).allowed).toBe(true);
    expect(data).toEqual(before);
    data.closings[0].casts[0].beautyAllowance = 500;
    expect(calculateMonthlyAccounting(data, month, adjustments()).castRewards[0].beautyAllowance).toBe(500);
  });

  it("旧500円を新しいなしで取消し、旧日次原本の500円を保持する", () => {
    const data = beautyData(false);
    data.closings[0].casts[0].beautyAllowance = 500;
    const result = calculateMonthlyAccounting(data, month, adjustments());
    expect(result.castRewards[0]).toMatchObject({ beautyAllowance: 0, grossPay: 12000 });
    expect(result.castSalesReports[0].totals.beautyAllowance).toBe(0);
    expect(data.closings[0].casts[0].beautyAllowance).toBe(500);
  });

  it("体入日経費を保持し、同月在籍化後の在籍出勤分だけ報酬へ加算する", () => {
    const trial = cast({ id: "trial-cast", status: "trial", hiredAt: undefined, convertedToCastId: "cast-1", trialDate: month + "-02", trialHourlyRate: 1500 });
    const member = cast({ hiredAt: month + "-03", convertedFromTrialId: trial.id });
    const trialClosing = approvedClosing({ casts: [dailyCast({ masterId: trial.id, kind: "trial", hourlyRate: 1500 })],
      expenses: [{ id: "trial-beauty", category: "beautyTrial", payee: trial.name, personId: trial.id, amount: 2000 }],
    });
    const regularClosing = approvedClosing({ id: "closing-2", businessDate: month + "-03", casts: [dailyCast()] });
    const data = workspace({ casts: [trial, member], closings: [trialClosing, regularClosing], beautyMonths: {
      [month]: { revision: 1, casts: { [member.id]: { [regularClosing.businessDate]: { eligible: true, attendanceClosingId: regularClosing.id, attendanceIndex: 0, attendancePosCastId: "pos-cast-1" } } } },
    } });
    const result = calculateMonthlyAccounting(data, month, adjustments());
    expect(result.castRewards).toHaveLength(1);
    expect(result.castRewards[0]).toMatchObject({ id: member.id, beautyAllowance: 500, grossPay: 18500 });
    expect(result.castSalesReports[0].days.map((day) => day.beautyAllowance)).toEqual([2000, 500]);
    expect(result.expenses.byCategory.beautyTrial).toBe(2000);
    expect(trialClosing.casts[0].beautyAllowance).toBe(0);
    expect(trialClosing.expenses[0].amount).toBe(2000);
  });

  it("承認待ちや出勤根拠の不一致は警告し、月次確定を停止する", () => {
    const data = beautyData();
    data.closings[0].status = "submitted";
    expect(calculateMonthlyAccounting(data, month, adjustments()).warnings.join()).toContain("美容室手当は日次の承認待ち");
    expect(canFinalizeMonthlyAccounting(data, month, adjustments(), false).allowed).toBe(false);
    data.closings[0].status = "approved";
    data.beautyMonths![month].casts["cast-1"][month + "-02"].attendanceIndex = 3;
    const check = canFinalizeMonthlyAccounting(data, month, adjustments(), true);
    expect(check.allowed).toBe(false);
    expect(check.integrityIssues.join()).toContain("美容室手当に対応する送信済みの在籍出勤がありません");
    expect(calculateMonthlyAccounting(data, month, adjustments()).castRewards[0].beautyAllowance).toBe(0);
  });

  it("美容室手当の実値と出勤根拠を変更検知へ含め、未作成月と空月は同じとして扱う", async () => {
    const data = beautyData();
    data.beautyMonths = undefined;
    const empty = await monthlySourceFingerprint(data, month, adjustments());
    data.beautyMonths = { [month]: { revision: 0, casts: {} } };
    expect(await monthlySourceFingerprint(data, month, adjustments())).toBe(empty);
    const saved = beautyData();
    const eligible = await monthlySourceFingerprint(saved, month, adjustments());
    saved.beautyMonths![month].casts["cast-1"][month + "-02"].eligible = false;
    expect(await monthlySourceFingerprint(saved, month, adjustments())).not.toBe(eligible);
    saved.beautyMonths![month].casts["cast-1"][month + "-02"].eligible = true;
    saved.beautyMonths![month].casts["cast-1"][month + "-02"].attendanceIndex = 1;
    expect(await monthlySourceFingerprint(saved, month, adjustments())).not.toBe(eligible);
  });

  it("美容室手当込み確定結果を保存し、後日の入力変更で保存済み結果を再計算しない", () => {
    const data = beautyData();
    const result = calculateMonthlyAccounting(data, month, adjustments());
    const snapshot = buildMonthlySnapshot(month, 1, "a".repeat(64), adjustments(), result, data.closings, "accounting-user", "2026-10-01T00:00:00.000Z");
    expect(snapshot.calculationVersion).toBe(MONTHLY_CALCULATION_VERSION);
    const normalized = normalizeMonthlyAccountingSnapshot(snapshot, month, 1);
    expect(normalized?.castRewards[0].beautyAllowance).toBe(500);
    data.beautyMonths![month].casts["cast-1"][month + "-02"].eligible = false;
    expect(calculateMonthlyAccounting(data, month, adjustments()).castRewards[0].beautyAllowance).toBe(0);
    expect(normalized?.castRewards[0].beautyAllowance).toBe(500);
    expect(normalized?.castSalesReports[0].days[0].beautyAllowance).toBe(500);
  });
});
