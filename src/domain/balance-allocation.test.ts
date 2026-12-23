import { describe, expect, it } from "vitest";
import type { CastRecord, DailyCast, DailyClosing, DailyStaffWork, MonthlyAdjustments, StaffRecord, WorkspaceData } from "./gms";
import { calculateMonthlyAccounting } from "./month-accounting";
import { allocateBalancePayroll, type BalancePayrollAllocationInput } from "./balance-allocation";
import { buildStaffPaymentExport } from "./payroll-export";
import { mergeReconciledDailyCastInputs, normalizeDailyClosing } from "./gms";

const month = "2026-09";

function cast(overrides: Partial<DailyCast> = {}): DailyCast {
  return { masterId: "cast-1", posCastId: "pos-1", name: "花子", kind: "regular", startTime: "20:00", endTime: "00:00",
    hours: 4, hourlyRate: 3_000, honShimeiCount: 0, banaiShimeiCount: 0, dohanCount: 0, dohanBack: 0,
    honShimeiSales: 0, jonaiExtensionSales: 0, drinkSales: 0, drinkAllocations: [], bottles: [], liquorCost: 0,
    beautyAllowance: 0, dailyPayment: 0, advancePayment: 0, transportFee: 0, ...overrides };
}

function staffWork(overrides: Partial<DailyStaffWork> = {}): DailyStaffWork {
  return { staffId: "staff-1", name: "従業員", kind: "regular", startTime: "20:00", endTime: "00:00",
    hours: 4, hourlyRate: 1_500, dailyPayment: 0, ...overrides };
}

function closing(day: number, overrides: Partial<DailyClosing> = {}): DailyClosing {
  return { id: `day-${day}`, businessDate: `${month}-${String(day).padStart(2, "0")}`, status: "approved",
    submissionId: `submission-${day}`, checksum: "a".repeat(64), updatedAt: "2026-09-30T12:00:00Z",
    sales: { cashSales: 0, cardSales: 0, totalSales: 0 }, customers: { groupCount: 0, totalCustomers: 0 },
    nominations: { honShimeiCount: 0, jonaiCount: 0 }, casts: [], staffWork: [], drivers: [], expenses: [],
    staffDailyPaymentTotal: 0, dispatchStaffPayment: 0, dispatchCastPayment: 0, dispatchFee: 0, liquorDeliveryAmount: 0,
    cash: { cashSales: 0, cardSales: 0, totalSales: 0, cashFloat: 200_000, expenseAndPaymentTotal: 0,
      expectedClosingCash: 200_000, cashProfit: 0, actualClosingCash: 200_000, difference: 0 },
    posSnapshot: { transactions: [] } as unknown as DailyClosing["posSnapshot"], ...overrides };
}

function master(overrides: Partial<CastRecord> = {}): CastRecord {
  return { id: "cast-1", name: "花子", legalName: "", status: "active", hiredAt: `${month}-01`,
    hourlyRates: { [month]: 3_000 }, note: "", createdAt: "", updatedAt: "", ...overrides };
}

function staffMaster(overrides: Partial<StaffRecord> = {}): StaffRecord {
  return { id: "staff-1", name: "従業員", status: "active", hiredAt: `${month}-02`, hourlyRate: 1_500,
    note: "", createdAt: "", updatedAt: "", ...overrides };
}

function fixture(closings: DailyClosing[], options: {
  casts?: CastRecord[]; staff?: StaffRecord[]; archivedStaff?: StaffRecord[]; adjustments?: Partial<MonthlyAdjustments>;
} = {}): BalancePayrollAllocationInput {
  const adjustments: MonthlyAdjustments = { month, withholdingByCast: {}, staffSalesAllowance: {}, staffBottleAllowance: {},
    driverRemoteAllowance: {}, fixedExpenses: [], cardFee: 0, ...options.adjustments };
  const data: WorkspaceData & { archivedStaff?: StaffRecord[] } = { casts: options.casts || [], staff: options.staff || [],
    archivedStaff: options.archivedStaff, drivers: [], introducers: [], liquor: [], closings, adjustments: [adjustments], cashFloat: 200_000 };
  return { results: calculateMonthlyAccounting(data, month, adjustments), closings, month,
    staff: options.staff, archivedStaff: options.archivedStaff };
}

describe("収支表の日別給与配分", () => {
  it.each([false, true])("再体入の本人をまとめ、日別時給・既払いを収支と支払明細へ反映（同月入店 %s）", (hired) => {
    const trialCast = master({ id: "trial-cast", status: "trial", hiredAt: undefined, hourlyRates: {},
      trialDate: "2026-09-01", trialHourlyRate: 1_500, trialHourlyRates: { [month]: 2_000 },
      trialDailyRates: { "2026-09-02": 2_500 }, convertedToCastId: hired ? "cast-1" : undefined });
    const trialStaff = staffMaster({ id: "trial-staff", status: "trial", hiredAt: undefined, hourlyRate: undefined,
      trialDate: "2026-09-01", trialHourlyRate: 1_100, trialDailyRates: { "2026-09-02": 1_300 },
      convertedToStaffId: hired ? "staff-1" : undefined });
    const casts = [trialCast];
    const staff = [trialStaff];
    const days = [
      closing(1, {
        casts: [cast({ masterId: trialCast.id, kind: "trial", hourlyRate: 1_500, honShimeiCount: 1,
          dailyPayment: 6_000, honShimeiSales: 100_000 })],
        staffWork: [staffWork({ staffId: trialStaff.id, kind: "trial", hourlyRate: 1_100, dailyPayment: 4_400 })],
        staffDailyPaymentTotal: 4_400,
      }),
      closing(2, {
        casts: [cast({ masterId: trialCast.id, kind: "trial", hourlyRate: 2_500, honShimeiCount: 1,
          dailyPayment: 10_000, honShimeiSales: 200_000 })],
        staffWork: [staffWork({ staffId: trialStaff.id, kind: "trial", hourlyRate: 1_350, dailyPayment: 5_200 })],
        staffDailyPaymentTotal: 5_200,
      }),
    ];
    if (hired) {
      casts.push(master({ convertedFromTrialId: trialCast.id, hiredAt: "2026-09-03" }));
      staff.push(staffMaster({ convertedFromTrialId: trialStaff.id, hiredAt: "2026-09-03" }));
      days.push(closing(3, { casts: [cast()], staffWork: [staffWork()] }));
    }
    const { month: targetMonth, results, closings } = fixture(days, { casts, staff });
    expect(results.castRewards).toHaveLength(1);
    expect(results.castRewards[0]).toMatchObject({
      id: hired ? "cast-1" : trialCast.id, trialOnly: !hired, days: hired ? 3 : 2,
      appliedHourlyRates: hired ? [2_000, 2_500, 3_000] : [2_000, 2_500],
      hourlyPay: hired ? 30_000 : 18_000, dailyPayment: 16_000, honShimeiBack: hired ? 2_000 : 0,
    });
    expect(results.castSalesReports).toHaveLength(1);
    expect(results.castSalesReports[0].totals.totalSales).toBe(300_000);
    const input = { month: targetMonth, results, closings, staff };
    const output = allocateBalancePayroll(input).byDate;
    expect(output.map((day) => day.castHourly)).toEqual(hired ? [9_000, 11_000, 12_000] : [8_000, 10_000]);
    expect(output.map((day) => day.employeeGross)).toEqual(hired ? [4_400, 5_400, 6_000] : [4_400, 5_400]);
    const payments = buildStaffPaymentExport(input).rows;
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      id: hired ? "staff-1" : trialStaff.id, group: hired ? "regular" : "trial",
      daily: 9_600, net: hired ? 6_200 : 200, appliedHourlyRates: hired ? [1_100, 1_350, 1_500] : [1_100, 1_350],
    });
    expect(payments[0].days?.map((day) => day.dailyPayment)).toEqual(hired ? [4_400, 5_200, 0] : [4_400, 5_200]);
  });

  it("初日訂正後は再照合・再読込・月次でも日次時給と支払済み額を維持し、同名別人に時給を移さない", () => {
    const person = master({ status: "trial", trialDate: "2026-09-01", trialHourlyRate: 1_500,
      trialHourlyRates: { [month]: 2_000 }, trialDailyRates: { "2026-09-02": 2_500 } });
    const edited = cast({ kind: "trial", hourlyRate: 2_200, trialRateCorrected: true, dailyPayment: 8_800 });
    const generated = cast({ kind: "trial", hourlyRate: 2_000, dailyPayment: 10_000, hours: 5, endTime: "01:00" });
    const same = mergeReconciledDailyCastInputs([edited], [generated]).rows[0];
    expect(same).toMatchObject({ hourlyRate: 2_200, trialRateCorrected: true, dailyPayment: 8_800, hours: 5 });
    const other = mergeReconciledDailyCastInputs([edited], [{ ...generated, masterId: "other" }]).rows[0];
    expect(other.trialRateCorrected).toBeUndefined();
    expect(other.hourlyRate).toBe(2_000);
    const first = normalizeDailyClosing(closing(1, { casts: [same] }));
    expect(first.casts[0].trialRateCorrected).toBe(true);
    const second = closing(2, { casts: [cast({ kind: "trial", hourlyRate: 2_600,
      trialRateCorrected: true, dailyPayment: 10_000 })] });
    const input = fixture([first, second], { casts: [person] });
    expect(input.results.castRewards[0]).toMatchObject({ hourlyPay: 21_400, dailyPayment: 18_800, netPay: 2_600 });
    expect(allocateBalancePayroll(input).byDate.map((day) => day.castHourly)).toEqual([11_000, 10_400]);
    const invalid = normalizeDailyClosing(closing(1, { casts: [cast({ trialRateCorrected: true })] }));
    expect(invalid.casts[0].trialRateCorrected).toBeUndefined();
    expect(invalid.integrityIssues?.join("")).toContain("体入時給の訂正情報");
  });

  it("給与のない月は空、未承認・差戻し・他月は対象外にする", () => {
    expect(allocateBalancePayroll(fixture([]))).toEqual({ byDate: [] });
    const input = fixture([closing(2), closing(1), closing(3, { status: "returned" }), closing(4, { status: "submitted" }),
      closing(5, { businessDate: "2026-08-05" })]);
    expect(allocateBalancePayroll(input).byDate).toEqual([
      { businessDate: "2026-09-01", castHourly: 0, castSalesReward: 0, employeeGross: 0 },
      { businessDate: "2026-09-02", castHourly: 0, castSalesReward: 0, employeeGross: 0 },
    ]);
  });

  it("月間変更後の日別時給を1円のまま配分し、バックと美容室手当は発生日に計上する", () => {
    const input = fixture([
      closing(2, { casts: [cast({ hours: 2, hourlyRate: 1_000, banaiShimeiCount: 1, beautyAllowance: 500 })] }),
      closing(1, { casts: [cast({ hours: 4, hourlyRate: 1_000, honShimeiCount: 2, dohanCount: 1, dohanBack: 3_000 })] }),
    ], { casts: [master({ hourlyRates: { [month]: 3_007 } })] });
    // 日別12,028円・6,014円をそのまま使用。旧時給や10円時間比配分へ戻さない。
    expect(allocateBalancePayroll(input).byDate.map((day) => day.castHourly)).toEqual([17_028, 7_014]);
    expect(input.results.castRewards[0].grossPay).toBe(24_042);
  });

  it("日別売上比で月額の売上報酬を配分し、採用されない時給・バックは加算しない", () => {
    const input = fixture([
      closing(1, { casts: [cast({ honShimeiSales: 600_010, honShimeiCount: 3 })] }),
      closing(4, { casts: [cast({ jonaiExtensionSales: 610_010, beautyAllowance: 500 })] }),
      closing(5),
    ]);
    const reward = input.results.castRewards[0];
    expect(reward.adoptedSystem).toBe("salesReward");
    const expectedFirst = Math.floor(reward.salesReward * 600_010 / 1_210_020);
    const output = allocateBalancePayroll(input).byDate;
    expect(output.map((day) => day.castHourly)).toEqual([0, 0, 0]);
    expect(output.map((day) => day.castSalesReward)).toEqual([expectedFirst, reward.salesReward - expectedFirst + 500, 0]);
  });

  it.each([undefined, "2.50.1", "2.51.0", "3.0.0"])("新版 %s は日別売上報酬を1円配分し、売上0円でも本人の最終出勤日へ端数差だけを置く", (calculationVersion) => {
    const input = fixture([
      closing(4, { casts: [cast({ jonaiExtensionSales: 1_510_000 })] }),
      closing(6),
      closing(5, { casts: [cast({ beautyAllowance: 500 })] }),
      closing(1, { casts: [cast({ honShimeiSales: 1_000_010 })] }),
    ]);
    if (calculationVersion) input.snapshot = { schemaVersion: 3, calculationVersion };
    const before = structuredClone(input);
    const reward = input.results.castRewards[0];
    expect(reward.salesReward).toBe(1_631_506);
    const output = allocateBalancePayroll(input).byDate;
    expect(output.map((day) => day.castSalesReward)).toEqual([650_006, 981_499, 501, 0]);
    expect(output.every((day) => Number.isSafeInteger(day.castSalesReward))).toBe(true);
    expect(output.reduce((sum, day) => sum + day.castSalesReward, 0)).toBe(reward.grossPay);
    expect(input).toEqual(before);
  });

  it.each([
    [1, "2.12.0"], [2, "2.19.0"], [3, "2.20.0"], [3, "2.49.9"], [3, "2.50.0"],
    [1, "2.50.1"], [2, "2.50.1"],
  ] as const)("旧形式schema%s・計算版%sの確定済み売上報酬は月額も10円配分も変更しない", (schemaVersion, calculationVersion) => {
    const input = fixture([
      closing(1, { casts: [cast({ honShimeiSales: 1_000_010 })] }),
      closing(4, { casts: [cast({ jonaiExtensionSales: 1_510_000 })] }),
      closing(5, { casts: [cast({ beautyAllowance: 500 })] }),
    ]);
    input.snapshot = { schemaVersion, calculationVersion };
    const reward = input.results.castRewards[0];
    // 当時の10円切捨てで確定した額。現在の報酬式から計算し直さない。
    Object.assign(reward, { salesReward: 1_631_500, adoptedReward: 1_631_500, grossPay: 1_632_000, netPay: 1_632_000 });
    input.results.balance.cast = reward.grossPay;
    const before = structuredClone(input);
    const output = allocateBalancePayroll(input).byDate;
    expect(output.map((day) => day.castSalesReward)).toEqual([650_000, 981_490, 510]);
    expect(output.reduce((sum, day) => sum + day.castSalesReward, 0)).toBe(reward.grossPay);
    expect(input).toEqual(before);
  });

  it("新版でも日別売上が0円の日へ比例配分せず、ちょうど1円の配分を誤差で切り落とさない", () => {
    const input = fixture([
      closing(1, { casts: [cast()] }),
      closing(2, { casts: [cast({ honShimeiSales: 600_010 })] }),
      closing(3, { casts: [cast({ honShimeiSales: 610_010 })] }),
    ]);
    expect(allocateBalancePayroll(input).byDate.map((day) => day.castSalesReward)).toEqual([0, 360_006, 366_006]);
  });

  it("新売上報酬の配分基準が全日0円なら正額を残差として押し込まず停止する", () => {
    const input = fixture([closing(1, { casts: [cast({ hours: 0 })] }), closing(2, { casts: [cast({ hours: 0 })] })]);
    const reward = input.results.castRewards[0];
    Object.assign(reward, { salesReward: 1, adoptedSystem: "salesReward", adoptedReward: 1, grossPay: 1, netPay: 1 });
    expect(() => allocateBalancePayroll(input)).toThrow("配分基準が0");
    Object.assign(reward, { salesReward: 0, adoptedReward: 0, grossPay: 0, netPay: 0 });
    expect(allocateBalancePayroll(input).byDate.map((day) => day.castSalesReward)).toEqual([0, 0]);
  });

  it("新売上報酬の月額に小数が残る不正値を日別の端数調整で隠さない", () => {
    const input = fixture([closing(1, { casts: [cast({ honShimeiSales: 1_210_000 })] })]);
    Object.assign(input.results.castRewards[0], { salesReward: 726_000.5, adoptedReward: 726_000.5, grossPay: 726_000.5, netPay: 726_000.5 });
    expect(() => allocateBalancePayroll(input)).toThrow("月額が1円単位");
  });

  it("同月体入→在籍は保存済みの統合報酬で配分し、体入の美容室経費を二重加算しない", () => {
    const trial = cast({ masterId: "trial-1", kind: "trial", hourlyRate: 1_500, honShimeiCount: 1, dailyPayment: 6_000 });
    const input = fixture([
      closing(1, { casts: [trial], expenses: [{ id: "beauty", category: "beautyTrial", payee: "花子", personId: "trial-1", amount: 500 }] }),
      closing(2, { casts: [cast({ beautyAllowance: 500 })] }),
    ], { casts: [master({ convertedFromTrialId: "trial-1", hiredAt: `${month}-02` })] });
    expect(input.results.castSalesReports[0].totals.beautyAllowance).toBe(1_000);
    expect(input.results.castRewards[0].beautyAllowance).toBe(500);
    const output = allocateBalancePayroll(input).byDate;
    // 体入6,000円と在籍12,000円の発生日を保持し、時間比で均さない。
    expect(output.map((day) => day.castHourly)).toEqual([7_000, 12_500]);
    expect(output.reduce((sum, day) => sum + day.castHourly, 0)).toBe(input.results.castRewards[0].grossPay);
  });

  it("体入のみも日別1円切捨て額を使用し、支払済額や最終日の給与を書き換えない", () => {
    const input = fixture([
      closing(1, { casts: [cast({ kind: "trial", hours: 4.25, hourlyRate: 2_007, dailyPayment: 8_520, honShimeiCount: 1 })] }),
      closing(2, { casts: [cast({ kind: "trial", hours: 4.25, hourlyRate: 3_007, dailyPayment: 12_770 })] }),
    ]);
    const reward = input.results.castRewards[0];
    expect(reward.trialOnly).toBe(true);
    expect(reward.hourlyPay).toBe(21_308);
    const before = structuredClone(input.closings);
    expect(allocateBalancePayroll(input).byDate.map((day) => day.castHourly)).toEqual([8_529, 12_779]);
    expect(input.closings).toEqual(before);
    expect(reward.dailyPayment).toBe(21_290);
  });

  it("旧100円単位の体入月額を維持し、保存時給の改変を端数調整で隠さない", () => {
    const input = fixture([closing(1, { casts: [cast({ kind: "trial", hours: 4.25, hourlyRate: 2_007 })] })]);
    const reward = input.results.castRewards[0];
    input.snapshot = { schemaVersion: 1, calculationVersion: "2.12.0" };
    reward.hourlyPay = reward.hourlyAndBack = reward.adoptedReward = reward.grossPay = reward.netPay = 8_500;
    expect(allocateBalancePayroll(input).byDate[0].castHourly).toBe(8_500);
    input.closings[0].casts[0].hourlyRate += 1_000;
    expect(() => allocateBalancePayroll(input)).toThrow("端数差として配分できません");
  });

  it("旧確定データの1円単位月額・バックを新ルールで丸め直さない", () => {
    const input = fixture([closing(1, { casts: [cast()] }), closing(3, { casts: [cast()] })]);
    const reward = input.results.castRewards[0];
    input.snapshot = { schemaVersion: 2, calculationVersion: "2.19.0" };
    reward.hourlyPay = 24_003;
    reward.bottleBack = 333;
    reward.hourlyAndBack = reward.adoptedReward = reward.grossPay = reward.netPay = 24_336;
    const report = input.results.castSalesReports[0];
    report.days[0].backs.find((back) => back.key === "bottle")!.amount = 333;
    report.days[0].backTotal = 333;
    report.totals.backs.find((back) => back.key === "bottle")!.amount = 333;
    report.totals.backTotal = 333;
    const before = structuredClone(input);
    expect(allocateBalancePayroll(input).byDate.map((day) => day.castHourly)).toEqual([12_333, 12_003]);
    expect(input).toEqual(before);
  });

  it("スタッフ時給は各日1円切捨て、ドライバー日給は変更せず、手当のみ最終出勤日に置く", () => {
    const input = fixture([
      closing(1, { staffWork: [staffWork({ hours: 4.25, hourlyRate: 1_507, dailyPayment: 3_000 })],
        drivers: [{ driverId: "driver-1", name: "運転手", dailyRate: 5_000, dailyPayment: 2_000 }], dispatchStaffPayment: 99_999 }),
      closing(2, { staffWork: [staffWork({ hours: 2.25, hourlyRate: 1_607 })] }),
      closing(3, { drivers: [{ driverId: "driver-1", name: "運転手", dailyRate: 6_000, dailyPayment: 0 }] }),
      closing(4),
    ], { adjustments: { staffSalesAllowance: { "staff-1": 400 }, staffBottleAllowance: { "staff-1": 200 }, driverRemoteAllowance: { "driver-1": 1_000 } } });
    const output = allocateBalancePayroll(input).byDate;
    expect(output.map((day) => day.employeeGross)).toEqual([11_404, 4_215, 7_000, 0]);
    expect(output.reduce((sum, day) => sum + day.employeeGross, 0)).toBe(22_619);
  });

  it("在籍スタッフの月度訂正単価を全日へ配分し、確定後の名前変更・単価変更・削除を持ち込まない", () => {
    const input = fixture([
      closing(1, { staffWork: [staffWork({ hours: 5.5, hourlyRate: 1300 })] }),
      closing(2, { staffWork: [staffWork({ hours: 6.5, hourlyRate: 1300 })] }),
    ], { staff: [staffMaster({ hourlyRate: 1400, hourlyRates: { [month]: 1400 } })] });
    expect(input.results.staffPayroll[0].hourly).toBe(16800);
    expect(allocateBalancePayroll(input).byDate.map((day) => day.employeeGross)).toEqual([7700, 9100]);
    const before = structuredClone(input.closings);
    input.snapshot = { schemaVersion: 3, calculationVersion: "2.25.0" };
    input.staff![0].name = "変更後の名前";
    input.staff![0].hourlyRates = { [month]: 9000 };
    expect(allocateBalancePayroll(input).byDate.map((day) => day.employeeGross)).toEqual([7700, 9100]);
    input.staff = [];
    expect(allocateBalancePayroll(input).byDate.map((day) => day.employeeGross)).toEqual([7700, 9100]);
    expect(input.closings).toEqual(before);
  });

  it("未確定の月度単価訂正後に古い集計値を出力せず、日額は保存適用単価とも突合する", () => {
    const input = fixture([closing(1, { staffWork: [staffWork({ hourlyRate: 1300 })] })],
      { staff: [staffMaster({ hourlyRates: { [month]: 1400 } })] });
    input.staff![0].hourlyRates = { [month]: 1500 };
    expect(() => allocateBalancePayroll(input)).toThrow("適用時給");
    input.snapshot = { schemaVersion: 3, calculationVersion: "2.25.0" };
    input.results.staffPayroll[0].hourlySources![0].hourlyRate += 1;
    expect(() => allocateBalancePayroll(input)).toThrow("日別基本給与");
    delete input.results.staffPayroll[0].hourlySources;
    expect(() => allocateBalancePayroll(input)).toThrow("時給計算基準がありません");
  });

  it("2.24以前の確定月は月度単価を後付けせず、旧保存勤務単価で帳票突合する", () => {
    const input = fixture([closing(1, { staffWork: [staffWork({ hours: 4.25, hourlyRate: 1303 })] })]);
    input.snapshot = { schemaVersion: 3, calculationVersion: "2.24.0" };
    delete input.results.staffPayroll[0].hourlySources;
    input.staff = [staffMaster({ hourlyRates: { [month]: 9000 } })];
    expect(allocateBalancePayroll(input).byDate[0].employeeGross).toBe(5537);
  });

  it("未確定月に対象月のスタッフ単価がない場合、保存済み勤務単価で帳票を出力しない", () => {
    const input = fixture([closing(1, { staffWork: [staffWork()] })]);
    input.staff = [staffMaster({ hourlyRates: { "2026-10": 1800 } })];
    expect(() => allocateBalancePayroll(input)).toThrow("2026-09月度の適用時給が未設定");
  });

  it("同月入店前の売上・ボトル手当を、再体入の回数や勤務順によらず給与と収支へ一度だけ反映する", () => {
    const member = staffMaster({ convertedFromTrialId: "trial", hiredAt: "2026-09-03" });
    const trial = staffWork({ staffId: "trial", kind: "trial", dailyPayment: 6_000 });
    const input = fixture([
      closing(3, { staffWork: [staffWork()] }),
      closing(1, { staffWork: [trial], staffDailyPaymentTotal: 6_000 }),
      closing(2, { staffWork: [trial], staffDailyPaymentTotal: 6_000 }),
    ], { staff: [member], adjustments: { staffSalesAllowance: { trial: 5_000 }, staffBottleAllowance: { trial: 1_000 } } });
    expect(input.results.balance.staff).toBe(24_000);
    expect(allocateBalancePayroll(input).byDate.map((day) => day.employeeGross)).toEqual([6_000, 6_000, 12_000]);
    const { results, closings, staff } = input;
    expect(buildStaffPaymentExport({ month, results, closings, staff }).rows).toMatchObject([{
      id: member.id, group: "regular", hourly: 18_000, sales: 5_000, bottle: 1_000, gross: 24_000, daily: 12_000, net: 12_000,
    }]);
  });

  it("同月体入→在籍スタッフは明示IDのみを使い、退店・削除済みアーカイブでも配分できる", () => {
    const staff = staffMaster({ convertedFromTrialId: "trial-staff", hourlyRate: 2_000 });
    const input = fixture([
      closing(1, { staffWork: [staffWork({ staffId: "trial-staff", kind: "trial", dailyPayment: 6_000 })] }),
      closing(2, { staffWork: [staffWork({ hourlyRate: 2_000 })] }),
    ], { archivedStaff: [staff], adjustments: { staffSalesAllowance: { "staff-1": 1_000 } } });
    expect(allocateBalancePayroll(input).byDate.map((day) => day.employeeGross)).toEqual([6_000, 9_000]);
    input.archivedStaff = [];
    expect(() => allocateBalancePayroll(input)).toThrow("体入・在籍スタッフID");
  });

  it("月次確定後の同名マスタ・別の時給を給与へ適用しない", () => {
    const input = fixture([closing(1, { staffWork: [staffWork()], casts: [cast()] })]);
    input.staff = [staffMaster({ id: "other-staff", hourlyRate: 99_999, name: "従業員" })];
    expect(allocateBalancePayroll(input).byDate[0]).toMatchObject({ castHourly: 12_000, employeeGross: 6_000 });
  });

  it("在籍スタッフが物理削除済みでも体入の明示変換先が同月regular勤務にあれば復元できる", () => {
    const trial = staffMaster({ id: "trial-staff", status: "trial", convertedToStaffId: "staff-1" });
    const input = fixture([
      closing(1, { staffWork: [staffWork({ staffId: trial.id, kind: "trial" })] }),
      closing(2, { staffWork: [staffWork()] }),
    ], { staff: [trial] });
    expect(allocateBalancePayroll(input).byDate.map((day) => day.employeeGross)).toEqual([6_000, 6_000]);
  });

  it("同じ体入IDに複数の在籍先が保存されている場合は推測せず停止する", () => {
    const active = staffMaster({ convertedFromTrialId: "trial-staff" });
    const other = staffMaster({ id: "other-staff", convertedFromTrialId: "trial-staff" });
    const input = fixture([
      closing(1, { staffWork: [staffWork({ staffId: "trial-staff", kind: "trial" })] }),
      closing(2, { staffWork: [staffWork(), staffWork({ staffId: "other-staff" })] }),
    ], { staff: [active] });
    input.staff = [active, other];
    expect(() => allocateBalancePayroll(input)).toThrow("一意に確認できません");
  });

  it("保存済みドライバー日給の不一致・同日の重複を検出する", () => {
    const input = fixture([closing(1, { drivers: [{ driverId: "driver", name: "運転手", dailyRate: 5_000, dailyPayment: 1_000 }] })]);
    input.closings[0].drivers[0].dailyRate += 100;
    expect(() => allocateBalancePayroll(input)).toThrow("ドライバー基本給与");
    input.closings[0].drivers[0].dailyRate -= 100;
    input.closings[0].drivers.push({ ...input.closings[0].drivers[0] });
    expect(() => allocateBalancePayroll(input)).toThrow("重複");
  });

  it("後月の在籍化マスタで過去の体入月の人物IDを置き換えない", () => {
    const input = fixture([closing(1, { staffWork: [staffWork({ staffId: "trial-staff", kind: "trial" })] })]);
    input.staff = [staffMaster({ convertedFromTrialId: "trial-staff", hiredAt: "2026-10-01" })];
    expect(allocateBalancePayroll(input).byDate[0].employeeGross).toBe(6_000);
  });

  it("勤務なしの手当行は勝手に月末へ置かず最終出勤日不明で停止する", () => {
    const input = fixture([closing(1)]);
    input.results.staffPayroll.push({ id: "staff-1", name: "従業員", hours: 0, hourly: 0, sales: 1_000, bottle: 0, gross: 1_000, daily: 0, net: 1_000 });
    expect(() => allocateBalancePayroll(input)).toThrow("最終出勤日がありません");
  });

  it("日次の変更で保存済みスタッフ月額・日払いと一致しなければ停止する", () => {
    const input = fixture([closing(1, { staffWork: [staffWork()] })]);
    input.closings[0].staffWork[0].hourlyRate += 100;
    expect(() => allocateBalancePayroll(input)).toThrow("適用時給");
    input.closings[0].staffWork[0].hourlyRate -= 100;
    input.closings[0].staffWork[0].dailyPayment += 10;
    expect(() => allocateBalancePayroll(input)).toThrow("日払い合計");
  });

  it("保存済み美容室のIDが復元不能なら名前で推測しない", () => {
    const input = fixture([closing(1, { casts: [cast({ beautyAllowance: 500 })] })]);
    input.closings[0].casts[0].masterId = "same-name-other-id";
    expect(() => allocateBalancePayroll(input)).toThrow("保存ID確認が必要");
  });

  it("報酬と日別バック・ID・営業日の不一致を残差で隠さない", () => {
    const input = fixture([closing(1, { casts: [cast({ honShimeiCount: 1 })] })]);
    input.results.castSalesReports[0].days[0].backs[0].amount += 10;
    expect(() => allocateBalancePayroll(input)).toThrow("バック合計");
    input.results.castSalesReports[0].days[0].backs[0].amount -= 10;
    input.results.castSalesReports[0].id = "wrong-id";
    expect(() => allocateBalancePayroll(input)).toThrow("人物ID");
    input.results.castSalesReports[0].id = "cast-1";
    input.closings.push(closing(1));
    expect(() => allocateBalancePayroll(input)).toThrow("重複");
  });

  it("配分基準ゼロで月額が正の場合は停止する", () => {
    const input = fixture([closing(1, { casts: [cast({ hours: 0 })] })]);
    const reward = input.results.castRewards[0];
    input.snapshot = { schemaVersion: 2, calculationVersion: "2.19.0" };
    reward.hourlyPay = reward.hourlyAndBack = reward.adoptedReward = reward.grossPay = 10;
    expect(() => allocateBalancePayroll(input)).toThrow("配分基準が0");
  });

  it.each([1, 2] as const)("schema%sの確定済みスタッフ時給は従来の日次生値と最終日端数を保持する", (schemaVersion) => {
    const input = fixture([
      closing(1, { staffWork: [staffWork({ hours: 4.25, hourlyRate: 1_507 })] }),
      closing(2, { staffWork: [staffWork({ hours: 2.25, hourlyRate: 1_607 })] }),
    ], { adjustments: { staffSalesAllowance: { "staff-1": 400 }, staffBottleAllowance: { "staff-1": 200 } } });
    input.snapshot = { schemaVersion, calculationVersion: schemaVersion === 1 ? "2.12.0" : "2.19.0" };
    const payroll = input.results.staffPayroll[0];
    delete payroll.hourlyByDay;
    payroll.hourly = 10_000;
    payroll.gross = payroll.net = 10_600;
    const before = structuredClone(input);
    expect(allocateBalancePayroll(input).byDate.map((day) => day.employeeGross)).toEqual([6_404.75, 4_195.25]);
    expect(input).toEqual(before);
  });

  it("schema3も未確定月と同じ日別1円額を使い、保存済み現金や日払いを変更しない", () => {
    const input = fixture([
      closing(1, { casts: [cast({ hours: 4.25, hourlyRate: 2_007, dailyPayment: 8_520 })],
        staffWork: [staffWork({ hours: 4.25, hourlyRate: 1_507, dailyPayment: 6_400 })] }),
      closing(2, { casts: [cast({ hours: 2.25, hourlyRate: 2_007 })],
        staffWork: [staffWork({ hours: 2.25, hourlyRate: 1_507 })] }),
    ]);
    const live = allocateBalancePayroll(input);
    input.snapshot = { schemaVersion: 3, calculationVersion: "2.20.0" };
    const before = structuredClone(input);
    expect(allocateBalancePayroll(input)).toEqual(live);
    expect(live.byDate.map((day) => [day.castHourly, day.employeeGross])).toEqual([[8_529, 6_404], [4_515, 3_390]]);
    expect(input).toEqual(before);
  });

  it.each([undefined, 3] as const)("新計算（snapshot=%s）の日別時給欠落を旧配分へフォールバックしない", (schemaVersion) => {
    const input = fixture([closing(1, { casts: [cast()], staffWork: [staffWork()] })]);
    if (schemaVersion) input.snapshot = { schemaVersion, calculationVersion: "2.20.0" };
    const reward = input.results.castRewards[0];
    const saved = reward.hourlyByDay;
    delete reward.hourlyByDay;
    expect(() => allocateBalancePayroll(input)).toThrow("日別時給内訳がありません");
    reward.hourlyByDay = saved;
    delete input.results.staffPayroll[0].hourlyByDay;
    expect(() => allocateBalancePayroll(input)).toThrow("日別時給内訳がありません");
  });

  it.each([
    ["月額不一致", (input: BalancePayrollAllocationInput) => { input.results.castRewards[0].hourlyByDay![0].amount += 1; }, "日別時給合計"],
    ["時間不一致", (input: BalancePayrollAllocationInput) => { input.results.castRewards[0].hourlyByDay![0].hours += .25; }, "勤務時間"],
    ["非出勤日", (input: BalancePayrollAllocationInput) => { input.results.castRewards[0].hourlyByDay![0].businessDate = "2026-09-03"; }, "出勤日が一致しません"],
    ["日付重複", (input: BalancePayrollAllocationInput) => { input.results.castRewards[0].hourlyByDay!.push({ ...input.results.castRewards[0].hourlyByDay![0] }); }, "重複"],
    ["1円未満", (input: BalancePayrollAllocationInput) => { input.results.castRewards[0].hourlyByDay![0].amount += .25; }, "1円単位"],
    ["負額", (input: BalancePayrollAllocationInput) => { input.results.castRewards[0].hourlyByDay![0].amount = -1; }, "1円単位"],
    ["NaN", (input: BalancePayrollAllocationInput) => { input.results.castRewards[0].hourlyByDay![0].amount = Number.NaN; }, "1円単位"],
    ["勤務0・給与あり", (input: BalancePayrollAllocationInput) => { input.results.castRewards[0].hourlyByDay![0].hours = 0; }, "勤務時間0"],
  ] as const)("キャスト日別時給の%sを最終日調整で隠さず停止する", (_label, change, error) => {
    const input = fixture([closing(1, { casts: [cast()] })]);
    change(input);
    expect(() => allocateBalancePayroll(input)).toThrow(error);
  });

  it("日別時給の保存順序ではなく営業日を一致させて使用する", () => {
    const input = fixture([
      closing(1, { casts: [cast({ hours: 4.25, hourlyRate: 2_007 })] }),
      closing(2, { casts: [cast({ hours: 2.25, hourlyRate: 2_007 })] }),
    ]);
    input.results.castRewards[0].hourlyByDay!.reverse();
    expect(allocateBalancePayroll(input).byDate.map((day) => day.castHourly)).toEqual([8_529, 4_515]);
  });

  it("同じキャストが同日複数勤務しても、日別合算後1円額とバック・手当を一度ずつ計上する", () => {
    const input = fixture([closing(1, { casts: [
      cast({ posCastId: "pos-shift-1", hours: .25, hourlyRate: 3_007, honShimeiCount: 1 }),
      cast({ posCastId: "pos-shift-2", hours: .25, hourlyRate: 3_007, honShimeiCount: 1, beautyAllowance: 500 }),
    ] })]);
    expect(input.results.castSalesReports[0].days).toHaveLength(2);
    expect(input.results.castRewards[0].hourlyByDay).toEqual([{ businessDate: "2026-09-01", hours: .5, amount: 1_503 }]);
    expect(allocateBalancePayroll(input).byDate).toEqual([
      { businessDate: "2026-09-01", castHourly: 4_003, castSalesReward: 0, employeeGross: 0 },
    ]);
  });

  it("同営業日の体入・在籍aliasを日別合算し、勤務行ごとの切捨てや時間比配分をしない", () => {
    const input = fixture([closing(1, { casts: [
      cast({ masterId: "trial-1", posCastId: "trial-pos", kind: "trial", hours: .25, hourlyRate: 1_507, honShimeiCount: 1, dailyPayment: 370 }),
      cast({ hours: .25, hourlyRate: 3_007, honShimeiCount: 2, beautyAllowance: 500 }),
    ] })], { casts: [master({ convertedFromTrialId: "trial-1", hiredAt: "2026-09-01", hourlyRates: { [month]: 3_007 } })] });
    expect(input.results.castSalesReports[0].days).toHaveLength(2);
    expect(input.results.castRewards[0].hourlyByDay).toEqual([{ businessDate: "2026-09-01", hours: .5, amount: 1_128 }]);
    const before = structuredClone(input);
    expect(allocateBalancePayroll(input).byDate[0].castHourly).toBe(4_628);
    expect(input).toEqual(before);
  });

  it("勤務0時間の出勤行も日別時給0円として保持し、スタッフ手当は最終出勤日に計上する", () => {
    const input = fixture([closing(1, { casts: [cast({ hours: 0 })], staffWork: [staffWork({ hours: 0 })] })],
      { adjustments: { staffSalesAllowance: { "staff-1": 1_001 } } });
    expect(allocateBalancePayroll(input).byDate).toEqual([
      { businessDate: "2026-09-01", castHourly: 0, castSalesReward: 0, employeeGross: 1_001 },
    ]);
  });

  it("売上報酬採用でも新計算の日別時給欠落を見逃さない", () => {
    const input = fixture([closing(1, { casts: [cast({ honShimeiSales: 1_300_000 })] })]);
    expect(input.results.castRewards[0].adoptedSystem).toBe("salesReward");
    delete input.results.castRewards[0].hourlyByDay;
    expect(() => allocateBalancePayroll(input)).toThrow("日別時給内訳がありません");
  });

  it("スタッフ日別時給は月額が一致しても保存勤務額と不一致なら停止する", () => {
    const input = fixture([
      closing(1, { staffWork: [staffWork({ hours: 4.25, hourlyRate: 1_507 })] }),
      closing(2, { staffWork: [staffWork({ hours: 2.25, hourlyRate: 1_507 })] }),
    ]);
    input.results.staffPayroll[0].hourlyByDay![0].amount += 1;
    input.results.staffPayroll[0].hourlyByDay![1].amount -= 1;
    expect(() => allocateBalancePayroll(input)).toThrow("日別基本給与");
  });

  it.each(["2.19.9", "2.20", "invalid", "1.99.0"])("schema3に非対応の計算版%sを拒否する", (calculationVersion) => {
    const input = fixture([closing(1, { casts: [cast()] })]);
    input.snapshot = { schemaVersion: 3, calculationVersion };
    expect(() => allocateBalancePayroll(input)).toThrow("保存形式を確認");
  });
});
