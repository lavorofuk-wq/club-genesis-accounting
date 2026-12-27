import { removeNewExpensesForLegacy } from "./legacy-expense-fixture.test-helper";
import { describe, expect, it } from "vitest";
import { balanceDailyCounts, buildBalanceExportReport, type BalanceExportInput } from "./balance-export";
import type { DailyCast, DailyClosing, MonthlyAdjustments, PosCastWork, PosItem } from "./gms";
import { calculateCash } from "./gms";
import { calculateCashFunding, cashFundingContext } from "./cash-funding";
import { buildMonthlySnapshot, calculateMonthlyAccounting } from "./month-accounting";

function work(id: string, kind: PosCastWork["castType"]): PosCastWork {
  return { castId: id, castName: id, castType: kind, isTrial: kind === "trial",
    startTime: "20:00", endTime: "02:00", breakMinutes: 0, hours: 6 };
}

function item(id: string, category: string, quantity = 1): PosItem {
  return { itemId: id, label: id, category, quantity, price: 2000,
    isHonShimei: category === "honShimei", isBanaiShimei: category === "jonai",
    isSet: false, isExtension: false, isBanaiExtension: false, isDiscount: false,
    backTargetCastIds: [], backTargetCastNames: [], banaiExtCastIds: [] };
}

function closing(): DailyClosing {
  const casts = ["regular", "trial"].map((kind) => ({
    masterId: kind, posCastId: kind, name: kind, kind,
  } as DailyCast));
  return {
    businessDate: "2026-09-02", casts,
    customers: { groupCount: 3, totalCustomers: 5 },
    nominations: { honShimeiCount: 3, jonaiCount: 2 },
    posSnapshot: { businessDate: "2026-09-02", nominations: { honShimeiCount: 3, jonaiCount: 2 },
      castWork: [work("regular", "regular"), work("trial", "trial"), work("agency", "dispatch"), work("trial-as-dispatch", "trial")],
      transactions: [{ transactionId: "tx", items: [item("hon", "honShimei", 3), item("jonai", "jonai", 2),
        { ...item("companion-a", "dohan"), backTargetCastIds: ["regular"] },
        { ...item("companion-b", "dohan"), backTargetCastIds: ["agency"] }] }],
    },
  } as unknown as DailyClosing;
}

describe("収支帳票の店舗全体本数・人数", () => {
  it("在籍と体入をL、明示派遣と派遣指定体入をOへ分離し、派遣分を含む本数を数える", () => {
    expect(balanceDailyCounts(closing())).toEqual({ groups: 3, customers: 5, honShimeiCount: 3,
      jonaiCount: 2, dohanCount: 2, castCount: 2, dispatchCastCount: 2 });
  });
  it("同伴2人の課金2件を2本とし、複数数量も組数ではなく商品数量で数える", () => {
    const data = closing();
    data.posSnapshot.transactions[0].items[2].quantity = 2;
    expect(balanceDailyCounts(data).dohanCount).toBe(3);
  });
  it("勤務時間0を任意に欠勤へ変えず、保存済み出勤人数を保つ", () => {
    const data = closing();
    data.posSnapshot.castWork[0].hours = 0;
    expect(balanceDailyCounts(data).castCount).toBe(2);
  });
  it.each([
    ["POS欠落", (d: DailyClosing) => { d.posSnapshot = undefined as never; }, "保存POS"],
    ["営業日違い", (d: DailyClosing) => { d.posSnapshot.businessDate = "2026-09-03"; }, "保存POS"],
    ["regularの保存行欠落", (d: DailyClosing) => { d.casts.shift(); }, "派遣と推定せず"],
    ["保存行に対応する勤務欠落", (d: DailyClosing) => { d.posSnapshot.castWork.shift(); }, "POS勤務"],
    ["勤務ID重複", (d: DailyClosing) => { d.posSnapshot.castWork.push(d.posSnapshot.castWork[0]); }, "勤務ID"],
    ["キャストID重複", (d: DailyClosing) => { d.casts.push(d.casts[0]); }, "出勤が重複"],
    ["キャスト名前違い", (d: DailyClosing) => { d.casts[0].name = "別人"; }, "名前・区分"],
    ["店舗本数とPOS本数違い", (d: DailyClosing) => { d.nominations.honShimeiCount = 4; }, "一致しません"],
    ["商品本数とPOS集計違い", (d: DailyClosing) => { d.posSnapshot.nominations.jonaiCount = 4; }, "一致しません"],
    ["同伴本数の小数", (d: DailyClosing) => { d.posSnapshot.transactions[0].items[2].quantity = .5; }, "整数"],
    ["商品重複", (d: DailyClosing) => { d.posSnapshot.transactions[0].items.push(d.posSnapshot.transactions[0].items[0]); }, "商品区分"],
    ["会計重複", (d: DailyClosing) => { d.posSnapshot.transactions.push(d.posSnapshot.transactions[0]); }, "会計明細"],
    ["客数欠落", (d: DailyClosing) => { d.customers.totalCustomers = undefined as never; }, "客数"],
  ] as const)("%sをゼロ件と誤表示せず停止する", (_name, mutate, error) => {
    const data = closing();
    mutate(data);
    expect(() => balanceDailyCounts(data)).toThrow(error);
  });
});


function fullInput(): BalanceExportInput {
  const casts: DailyCast[] = [{
    masterId: "regular", posCastId: "regular", name: "regular", kind: "regular",
    startTime: "20:00", endTime: "02:00", hours: 6, hourlyRate: 2000,
    honShimeiSales: 20000, jonaiExtensionSales: 4000, honShimeiCount: 1, banaiShimeiCount: 1,
    dohanCount: 1, dohanBack: 3000, bottles: [], liquorCost: 0, drinkSales: 0,
    beautyAllowance: 500, dailyPayment: 1000, advancePayment: 1500, transportFee: 500,
  }];
  const first: DailyClosing = {
    ...closing(), id: "day-1", status: "approved", submissionId: "submission-1", checksum: "a".repeat(64),
    updatedAt: "2026-09-03T12:00:00.000Z", submittedAt: "2026-09-03T10:00:00.000Z",
    casts, sales: { cashSales: 100001, cardSales: 50003, totalSales: 150004 },
    staffWork: [{ staffId: "staff", name: "スタッフ", kind: "regular", startTime: "20:00", endTime: "02:00",
      hours: 6, hourlyRate: 1500, dailyPayment: 2000 }],
    drivers: [{ driverId: "driver", name: "ドライバー", dailyRate: 4000, dailyPayment: 1000 }],
    staffDailyPaymentTotal: 2000,
    expenses: [{ id: "exp", category: "supplies", payee: "商店", amount: 1234 }],
    dispatchCastPayment: 6000, dispatchStaffPayment: 7000, dispatchFee: 800, liquorDeliveryAmount: 2000,
    cash: { cashSales: 100001, cardSales: 50003, totalSales: 150004, cashFloat: 200000,
      expenseAndPaymentTotal: 0, expectedClosingCash: 0, cashProfit: 0, actualClosingCash: 0, difference: 0 },
  };
  // trial は派遣指定であり、保存キャストとしては存在しない。
  const second = structuredClone(first);
  second.id = "day-2";
  second.businessDate = "2026-09-04";
  second.posSnapshot.businessDate = second.businessDate;
  second.updatedAt = "2026-09-05T12:00:00.000Z";
  const prior: DailyClosing[] = [];
  for (const row of [first, second]) {
    const cashInput = { sales: row.sales, cashFloat: 200000,
      expenses: 1234, regularDailyPayments: 1000, trialDailyPayments: 0, staffDailyPayments: 2000,
      driverDailyPayments: 1000, dispatchCastPayment: 6000, dispatchStaffPayment: 7000, dispatchFee: 800, actualClosingCash: 0 };
    const funding = calculateCashFunding(cashFundingContext(prior, row.businessDate, 200000),
      { companyReplenishment: 0, personalReplenishment: 0, companyTransfer: 0 }, calculateCash(cashInput).cashProfit, true);
    row.cash = calculateCash({ ...cashInput, funding });
    prior.push(row);
  }
  const adjustments: MonthlyAdjustments = {
    month: "2026-09", withholdingByCast: { regular: 333 }, staffSalesAllowance: { staff: 1200 },
    staffBottleAllowance: { staff: 300 }, driverRemoteAllowance: { driver: 500 },
    fixedExpenses: [{ id: "fixed", account: "家賃", amount: 60000 }], cardFee: 400,
    liquorDeliveryAmount: 3500, revision: 1,
  };
  const results = calculateMonthlyAccounting({ casts: [], staff: [], drivers: [], introducers: [], liquor: [],
    closings: [second, first], adjustments: [adjustments], cashFloat: 200000 }, "2026-09", adjustments);
  results.introducerPayments = [{ id: "intro_regular", introducerId: "intro", castId: "regular", introducer: "紹介者",
    cast: "regular", feeType: "sales10", honShimeiLiquorCost: 0, salesBase: 40000, salesFee: 4000,
    grossBase: 0, grossFee: 0, adopted: "売上10%", attendanceAdvisory: 100, entryAdvisory: 200,
    advisory: 300, total: 4300 }];
  results.balance.introducer = 4300;
  results.balance.totalCosts += 4300;
  results.balance.profit -= 4300;
  return { month: "2026-09", results, closings: [second, first], adjustments };
}

function fundingInput(): BalanceExportInput {
  const data = fullInput();
  const previous = structuredClone(data.closings[0]);
  previous.id = "previous-month";
  previous.businessDate = "2026-08-31";
  delete previous.cash.funding;
  previous.cash.expectedClosingCash = previous.cash.actualClosingCash = 150000;
  const earlier = [previous];
  data.closings.sort((a, b) => a.businessDate.localeCompare(b.businessDate)).forEach((closing, index) => {
    const cashInput = { sales: closing.sales, cashFloat: 200000,
      expenses: closing.expenses.reduce((sum, row) => sum + row.amount, 0), regularDailyPayments: 1000, trialDailyPayments: 0,
      staffDailyPayments: 2000, driverDailyPayments: 1000, dispatchCastPayment: 6000, dispatchStaffPayment: 7000, dispatchFee: 800, actualClosingCash: 0 };
    const beforeFunding = calculateCash(cashInput);
    const funding = calculateCashFunding(cashFundingContext(earlier, closing.businessDate, 200000),
      { companyReplenishment: index === 0 ? 20000 : 0, personalReplenishment: index === 0 ? 30000 : 0, companyTransfer: index === 0 ? 5000 : 2000 }, beforeFunding.cashProfit, true);
    closing.cash = calculateCash({ ...cashInput, funding });
    earlier.push(closing);
  });
  data.closings.unshift(previous);
  data.results = calculateMonthlyAccounting({ casts: [], staff: [], drivers: [], introducers: [], liquor: [], closings: data.closings,
    adjustments: [data.adjustments], cashFloat: 200000 }, data.month, data.adjustments);
  return data;
}

describe("収支帳票の月次突合", () => {
  it("社員手当は月次の人件費、社員日払いは損益外の前払いとして一度だけ現金控除する", () => {
    const data = fullInput();
    const baseline = buildBalanceExportReport(data);
    const baselineCosts = data.results.balance.totalCosts;
    data.adjustments.staffSalesAllowance.employee = 1000;
    data.adjustments.staffBottleAllowance.employee = 2000;
    data.closings.find((row) => row.businessDate === "2026-09-02")!.employeePayments = [
      { staffId: "employee", name: "社員", dailyPayment: 10000 },
    ];
    data.results.employeePayments = { rows: [{ id: "employee", name: "社員", sales: 1000, bottle: 2000,
      allowanceTotal: 3000, daily: 10000, days: [{ businessDate: "2026-09-02", dailyPayment: 10000 }] }],
    dailyTotal: 10000, allowanceTotal: 3000 };
    data.results.balance.staff += 3000;
    data.results.balance.totalCosts += 3000;
    data.results.balance.profit -= 3000;
    const prior: DailyClosing[] = [];
    for (const row of [...data.closings].sort((a, b) => a.businessDate.localeCompare(b.businessDate))) {
      const cashInput = { sales: row.sales, cashFloat: 200000, expenses: 1234,
        regularDailyPayments: 1000, trialDailyPayments: 0, staffDailyPayments: 2000,
        employeeDailyPayments: row.employeePayments?.reduce((sum, payment) => sum + payment.dailyPayment, 0) || 0,
        driverDailyPayments: 1000, dispatchCastPayment: 6000, dispatchStaffPayment: 7000, dispatchFee: 800, actualClosingCash: 0 };
      const funding = calculateCashFunding(cashFundingContext(prior, row.businessDate, 200000),
        { companyReplenishment: 0, personalReplenishment: 0, companyTransfer: 0 }, calculateCash(cashInput).cashProfit, true);
      row.cash = calculateCash({ ...cashInput, funding }); prior.push(row);
    }
    const before = structuredClone(data);
    const report = buildBalanceExportReport(data);
    expect(report.days).toEqual(baseline.days);
    expect(report.monthlyExpenses.employeeGross).toBe(3000);
    expect(data.results.balance.totalCosts).toBe(baselineCosts + 3000);
    expect(report.employeeDaily).toBe(baseline.employeeDaily + 10000);
    expect(report.employeeAdvance).toBe(10000);
    expect(data).toEqual(before);
  });
  it("現金補充・返済を別集計で渡し、損益日次列と実際の日払いは変えない", () => {
    const data = fundingInput();
    const before = structuredClone(data);
    const report = buildBalanceExportReport(data);
    expect(report.cashFunding).toEqual({ managedDays: 2, openingPersonalDebt: 0, companyReplenishment: 20000, personalReplenishment: 30000,
      companyTransfer: 7000, personalRepayment: 30000, closingPersonalDebt: 0, netCashMovement: 27000 });
    const legacy = structuredClone(data);
    legacy.closings.forEach((closing) => { delete closing.cash.funding; });
    legacy.results = calculateMonthlyAccounting({ casts: [], staff: [], drivers: [], introducers: [], liquor: [], closings: legacy.closings,
      adjustments: [legacy.adjustments], cashFloat: 200000 }, legacy.month, legacy.adjustments);
    expect(legacy.results.warnings.some((warning) => warning.includes("確認記録がありません"))).toBe(true);
    legacy.results.warnings = [];
    legacy.snapshot = buildMonthlySnapshot(legacy.month, 1, "b".repeat(64), legacy.adjustments, structuredClone(legacy.results), legacy.closings, "accounting", "2026-09-30T12:00:00.000Z");
    legacy.snapshot.calculationVersion = "2.20.0"; removeNewExpensesForLegacy(legacy.snapshot); removeNewExpensesForLegacy(legacy.results);
    const legacyReport = buildBalanceExportReport(legacy);
    expect(report.days).toEqual(legacyReport.days);
    expect(report.monthlyExpenses.expenses).toBe(legacyReport.monthlyExpenses.expenses + data.results.expenses.consumptionTax!);
    expect(report.castDailyAndAdvance).toBe(5000);
    expect(report.employeeDaily).toBe(6000);
    expect(data).toEqual(before);
  });

  it("補充のある未承認日次を隠して現金残高を出力しない", () => {
    const data = fundingInput();
    data.closings.at(-1)!.status = "returned";
    data.results = calculateMonthlyAccounting({ casts: [], staff: [], drivers: [], introducers: [], liquor: [], closings: data.closings,
      adjustments: [data.adjustments], cashFloat: 200000 }, data.month, data.adjustments);
    expect(data.results.cashFunding).toBeUndefined();
    expect(data.results.warnings.join("\n")).toContain("未承認・差戻し・取下げ");
    expect(() => buildBalanceExportReport(data)).toThrow("警告を解消");
    data.results.warnings = [];
    expect(() => buildBalanceExportReport(data)).toThrow("未承認・差戻し・取下げ");
  });

  it("現金移動・未返済残高を日次と突合し、確定時の集計を後から変更しない", () => {
    const data = fundingInput();
    data.results.cashFunding!.companyTransfer += 1;
    expect(() => buildBalanceExportReport(data)).toThrow("日次データと一致しません");
    data.results.cashFunding!.companyTransfer -= 1;
    data.snapshot = buildMonthlySnapshot(data.month, 1, "b".repeat(64), data.adjustments, structuredClone(data.results), data.closings, "accounting", "2026-09-30T12:00:00.000Z");
    data.results.cashFunding!.closingPersonalDebt += 1;
    expect(() => buildBalanceExportReport(data)).toThrow("月次確定時と一致しません");
  });

  it("補充集計のない旧確定月には新summaryを後付けしない", () => {
    const data = fullInput();
    data.closings.forEach((row) => { delete row.cash.funding; });
    delete data.results.cashFunding;
    data.snapshot = buildMonthlySnapshot(data.month, 1, "b".repeat(64), data.adjustments, structuredClone(data.results), data.closings, "accounting", "2026-09-30T12:00:00.000Z");
    data.snapshot.calculationVersion = "2.20.0"; removeNewExpensesForLegacy(data.snapshot); removeNewExpensesForLegacy(data.results);
    const report = buildBalanceExportReport(data);
    expect(Object.hasOwn(report, "cashFunding")).toBe(false);
    expect(Object.hasOwn(data.snapshot, "cashFunding")).toBe(false);
  });

  it.each(["2.21.0", "2.21.1"])("%sで対象0日として確定した月は当時の集計を保持し、新しい確認を後付けしない", (version) => {
    const data = fullInput();
    data.closings.forEach((row) => { delete row.cash.funding; });
    data.results.cashFunding = { managedDays: 0, openingPersonalDebt: 0, closingPersonalDebt: 0,
      companyReplenishment: 0, personalReplenishment: 0, companyTransfer: 0, personalRepayment: 0, netCashMovement: 0 };
    data.snapshot = buildMonthlySnapshot(data.month, 1, "b".repeat(64), data.adjustments, structuredClone(data.results), data.closings, "accounting", "2026-09-30T12:00:00.000Z");
    data.snapshot.calculationVersion = version; removeNewExpensesForLegacy(data.snapshot); removeNewExpensesForLegacy(data.results);
    const before = structuredClone(data);
    expect(buildBalanceExportReport(data).cashFunding).toEqual(data.snapshot.cashFunding);
    expect(data).toEqual(before);
    data.snapshot.calculationVersion = "2.22.0"; removeNewExpensesForLegacy(data.snapshot); removeNewExpensesForLegacy(data.results);
    expect(() => buildBalanceExportReport(data)).toThrow(/確認記録がありません/);
  });

  it("未確定月の未入力を、結果警告を消しても0円集計として出力しない", () => {
    const data = fullInput();
    delete data.closings[0].cash.funding;
    data.results.warnings = [];
    expect(() => buildBalanceExportReport(data)).toThrow(/確認記録がありません/);
  });

  it("新しい日別1円時給を月次・帳票に一致させ、支払済み日払いと現金照合は保持する", () => {
    const data = fullInput();
    for (const closing of data.closings) {
      const hours = closing.businessDate === "2026-09-02" ? 4.25 : 2.25;
      closing.casts[0].hours = hours;
      closing.casts[0].hourlyRate = 2007;
      closing.staffWork[0].hours = hours;
      closing.staffWork[0].endTime = hours === 4.25 ? "00:15" : "22:15";
      closing.staffWork[0].hourlyRate = 1507;
    }
    const before = structuredClone(data.closings);
    data.results = calculateMonthlyAccounting({ casts: [], staff: [], drivers: [], introducers: [], liquor: [],
      closings: data.closings, adjustments: [data.adjustments], cashFloat: 200000 }, data.month, data.adjustments);
    const report = buildBalanceExportReport(data);
    expect(report.days.map((day) => day.castHourly)).toEqual([13529, 9515]);
    expect(report.days.map((day) => day.employeeGross)).toEqual([17404, 16390]);
    expect(report.days.every((day) => Number.isInteger(day.castHourly) && Number.isInteger(day.employeeGross))).toBe(true);
    expect(report.castDailyAndAdvance).toBe(5000);
    expect(report.employeeDaily).toBe(6000);
    expect(data.closings).toEqual(before);
    data.snapshot = buildMonthlySnapshot(data.month, 1, "b".repeat(64), data.adjustments,
      structuredClone(data.results), data.closings, "user", "2026-09-30T12:00:00.000Z");
    expect(data.snapshot.schemaVersion).toBe(3);
    expect(buildBalanceExportReport(data)).toEqual(report);
  });

  it("新計算の日別時給内訳が欠落したら帳票出力を停止する", () => {
    const data = fullInput();
    delete data.results.castRewards[0].hourlyByDay;
    expect(() => buildBalanceExportReport(data)).toThrow("日別時給内訳がありません");
  });

  it.each([0, 30001])("歩合なし・当月分割額%s円は月次行と現金残高へ一度だけ反映する", async (amount) => {
    const data = fullInput();
    const { balance, introducerPayments } = data.results;
    const original = balance.introducer;
    Object.assign(introducerPayments[0], {
      feeType: "none", salesFee: 0, grossFee: 0, adopted: "紹介料発生なし",
      attendanceAdvisoryEnabled: false, attendanceAdvisory: 0, entryAdvisoryEnabled: true, entryAdvisory: amount,
      entryInstallment: { total: 100000, remaining: 100000 - amount, index: 1, count: 3 },
      advisory: amount, total: amount,
    });
    balance.introducer = amount;
    balance.totalCosts += amount - original;
    balance.profit -= amount - original;
    const report = buildBalanceExportReport(data);
    expect(report.monthlyExpenses.introducerPayment).toBe(amount);
    expect(report.days.map((day) => day.introducerPayment)).toEqual([0, 0]);
    const { createMonthlyBalanceWorkbook } = await import("../lib/xlsx/balance");
    const sheet = createMonthlyBalanceWorkbook(data, "未確定").worksheets[0];
    expect(sheet.getCell("S35").result).toBe(amount);
    expect(sheet.getCell("M38").result).toBe(data.results.sales.cash - balance.totalCosts + report.castTransport
      + report.cardFee + (report.cashFunding?.netCashMovement ?? 0));
  });

  it("月額費用・紹介者支払を月次経費行へ分離し、派遣支払と給与の日別配賦を維持する", () => {
    const data = fullInput();
    const before = structuredClone(data);
    const report = buildBalanceExportReport(data);
    expect(report.days.map((day) => day.businessDate)).toEqual(["2026-09-02", "2026-09-04"]);
    expect(report.days.map((day) => day.introducerPayment)).toEqual([0, 0]);
    expect(report.monthlyExpenses).toEqual({ expenses: 72900, introducerPayment: 4300 });
    expect(report.days.map((day) => day.expenses)).toEqual([2034, 2034]);
    expect(report.days.map((day) => day.employeeGross)).toEqual([20000, 22000]);
    expect(report.days.map((day) => day.dispatchCastPayment)).toEqual([6000, 6000]);
    expect(report.days.map((day) => day.dispatchCastCount)).toEqual([3, 3]);
    expect(report.days[0].cashSales).toBe(100001);
    expect(report.days[0].cardSales).toBe(50003);
    expect(report.days[0].totalSales).toBe(150004);
    expect(report.castDailyAndAdvance).toBe(5000);
    expect(report.employeeDaily).toBe(6000);
    expect(report.castTransport).toBe(1000);
    expect(report.castWithholding).toBe(0);
    expect(data).toEqual(before);
  });
  it("店舗登録の酒代・紹介料と日付指定経費は当日を維持し、未指定入力だけ月次行へ加える", () => {
    const data = fullInput();
    const before = buildBalanceExportReport(data);
    const introductions = structuredClone(data.results.introducerPayments);
    const day = data.closings.find((row) => row.businessDate === "2026-09-02")!;
    day.expenses.push({ id: "daily-liquor", category: "liquor", payee: "当日酒代", amount: 300 },
      { id: "daily-introduction", category: "introduction", payee: "当日紹介料", amount: 400 });
    data.adjustments.expenseInputs = [
      { id: "dated", category: "liquor", payee: "日付指定酒代", amount: 2000, businessDate: "2026-09-02" },
      { id: "monthly", category: "transportOther", payee: "月次入力", amount: 500 },
    ];
    data.results = calculateMonthlyAccounting({ casts: [], staff: [], drivers: [], introducers: [], liquor: [],
      closings: data.closings, adjustments: [data.adjustments], cashFloat: 200000 }, data.month, data.adjustments);
    data.results.introducerPayments = introductions;
    data.results.balance.introducer = 4300;
    data.results.balance.totalCosts += 4300;
    data.results.balance.profit -= 4300;
    const source = structuredClone(data);
    const report = buildBalanceExportReport(data);
    expect(report.days.map((row) => row.expenses)).toEqual([4734, 2034]);
    expect(report.days.map((row) => row.introducerPayment)).toEqual([0, 0]);
    expect(report.monthlyExpenses).toEqual({ expenses: 73400, introducerPayment: 4300 });
    expect(report.days.map(({ expenses: _expenses, ...row }) => row)).toEqual(before.days.map(({ expenses: _expenses, ...row }) => row));
    expect(data).toEqual(source);
  });
  it("現金残高の展開式は各支払を1回だけ引き、実入金控除済みカード手数料を除く", () => {
    const data = fullInput();
    const report = buildBalanceExportReport(data);
    const result = data.results;
    const employeeNet = result.staffPayroll.reduce((sum, row) => sum + row.net, 0)
      + result.driverPayroll.reduce((sum, row) => sum + row.net, 0);
    const expanded = result.sales.cash - report.castNet - report.castWithholding - result.balance.introducer
      - employeeNet - report.castDailyAndAdvance - report.employeeDaily - result.expenses.total + report.cardFee;
    expect(report.cardFee).toBe(400);
    expect(expanded).toBe(result.sales.cash - result.balance.totalCosts + report.castTransport + report.cardFee);
  });
  it.each([false, true])("カード手数料は現金残高用に渡すだけで元の損益・旧確定額を変えない（確定=%s）", (closed) => {
    const data = fullInput();
    if (closed) {
      data.snapshot = buildMonthlySnapshot(data.month, 1, "b".repeat(64), data.adjustments,
        structuredClone(data.results), data.closings, "user", "2026-09-30T12:00:00.000Z");
      data.snapshot.calculationVersion = "2.36.0"; removeNewExpensesForLegacy(data.snapshot); removeNewExpensesForLegacy(data.results);
    }
    const before = structuredClone(data);
    const report = buildBalanceExportReport(data);
    expect(report.cardFee).toBe(data.results.expenses.cardFee);
    expect(report.days.map((day) => day.expenses)).toEqual([2034, 2034]);
    expect(report.monthlyExpenses).toEqual({ expenses: closed ? 63900 : 72900, introducerPayment: 4300 });
    const costs = report.days.reduce((sum, day) => sum + day.castHourly + day.castSalesReward
      + day.dispatchCastPayment + day.employeeGross + day.introducerPayment + day.expenses, 0)
      + report.monthlyExpenses.expenses + report.monthlyExpenses.introducerPayment;
    expect(costs).toBe(before.results.balance.totalCosts);
    expect(report.days.reduce((sum, day) => sum + day.totalSales, 0) - costs).toBe(before.results.balance.profit);
    expect(data).toEqual(before);
  });
  it("承認操作順や一覧順は計上先を変えず、対象月の未確認日次追加は出力を停止する", () => {
    const data = fullInput();
    const expected = buildBalanceExportReport(data);
    data.closings.reverse();
    data.closings[0].approvedAt = "2026-09-30T12:00:00.000Z";
    expect(buildBalanceExportReport(data)).toEqual(expected);
    for (const status of ["submitted", "returned", "withdrawn"] as const) {
      data.closings.push({ ...data.closings[0], id: status, businessDate: "2026-09-30", status });
    }
    data.closings.push({ ...data.closings[0], id: "next-month", businessDate: "2026-10-01" });
    expect(() => buildBalanceExportReport(data)).toThrow();
  });
  it("承認済み営業日がない月の費用を架空の日次へ計上せず、理由を表示する", () => {
    const data = fullInput();
    data.closings = [];
    data.results = calculateMonthlyAccounting({ casts: [], staff: [], drivers: [], introducers: [], liquor: [],
      closings: [], adjustments: [data.adjustments], cashFloat: 200000 }, data.month, data.adjustments);
    expect(() => buildBalanceExportReport(data)).toThrow("承認済み営業日がない");
  });
  it("営業日も金額もない月は空の帳票を出力できる", () => {
    const data = fullInput();
    data.closings = [];
    data.adjustments.fixedExpenses = [];
    data.adjustments.liquorDeliveryAmount = 0;
    data.adjustments.cardFee = 0;
    data.results = calculateMonthlyAccounting({ casts: [], staff: [], drivers: [], introducers: [], liquor: [],
      closings: [], adjustments: [data.adjustments], cashFloat: 200000 }, data.month, data.adjustments);
    const report = buildBalanceExportReport(data);
    expect(report.days).toEqual([]);
    expect(report.monthlyExpenses).toEqual({ expenses: 0, introducerPayment: 0 });
    expect(buildBalanceExportReport(data).approvedDays).toBe(0);
  });
  it("未来月の承認前日次は含めず、月次確定時の日次の保存世代を突合する", () => {
    const data = fullInput();
    const report = buildBalanceExportReport(data);
    data.snapshot = buildMonthlySnapshot(data.month, 1, "b".repeat(64), data.adjustments,
      structuredClone(data.results), data.closings, "user", "2026-09-30T12:00:00.000Z");
    data.closings.push({ ...data.closings[0], businessDate: "2026-10-01", id: "pending", status: "submitted" });
    data.closings.push({ ...data.closings[0], businessDate: "2026-10-02", id: "returned", status: "returned" });
    data.closings.push({ ...data.closings[0], businessDate: "2026-10-03", id: "draft", status: "withdrawn" });
    expect(buildBalanceExportReport(data)).toEqual(report);
    data.closings[0].updatedAt = "2026-09-05T13:00:00.000Z";
    expect(() => buildBalanceExportReport(data)).toThrow("保存世代");
  });
  it("確定済みの日別売上を別配分へ変更した結果を出力しない", () => {
    const data = fullInput();
    data.snapshot = buildMonthlySnapshot(data.month, 1, "b".repeat(64), data.adjustments,
      structuredClone(data.results), data.closings, "user", "2026-09-30T12:00:00.000Z");
    data.results.castSalesReports[0].days[0].hours += .25;
    expect(() => buildBalanceExportReport(data)).toThrow("月次確定時と一致");
  });
  it("保存済みのキャスト日払いが月次と違えば現金残高を出力しない", () => {
    const data = fullInput();
    data.closings[0].casts[0].dailyPayment += 1;
    expect(() => buildBalanceExportReport(data)).toThrow("キャスト日払い・立替");
  });
});
