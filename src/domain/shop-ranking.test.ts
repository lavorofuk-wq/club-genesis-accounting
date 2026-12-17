import { describe, expect, it } from "vitest";
import { calculateCash, type CastRecord, type DailyClosing, type MonthlyAdjustments } from "./gms";
import { calculateCashFunding, cashFundingContext } from "./cash-funding";
import { buildCastSalesRanking, buildCastSalesRankingRoster } from "./cast-sales-ranking";
import { buildMonthlySnapshot, calculateMonthlyAccounting, type AccountingWorkspaceData } from "./month-accounting";
import { shopRanking } from "./shop-ranking";

const month = "2026-09";
const day = "2026-09-01";
const cast: CastRecord = {
  id: "c1", name: "あい", legalName: "非公開の本名", status: "active", hiredAt: day,
  hourlyRates: { [month]: 3500 }, note: "非公開の備考", createdAt: day, updatedAt: day,
};
const adjustments: MonthlyAdjustments = {
  month, castInputs: [
    { id: "sale", castId: cast.id, castName: cast.name, kind: "sales", label: "非公開の名目", amount: 90000, businessDate: day },
    { id: "pay", castId: cast.id, castName: cast.name, kind: "allowance", label: "非公開の手当", amount: 33333 },
  ],
  withholdingByCast: {}, staffSalesAllowance: {}, staffBottleAllowance: {}, driverRemoteAllowance: {},
  fixedExpenses: [{ id: "cost", account: "非公開の経費", amount: 800000 }], cardFee: 0,
};

function fixture(): AccountingWorkspaceData {
  const sales = { cashSales: 210000, cardSales: 0, totalSales: 210000 };
  const customers = { groupCount: 2, totalCustomers: 3 };
  const nominations = { honShimeiCount: 2, jonaiCount: 1 };
  const funding = calculateCashFunding(cashFundingContext([], day, 200000),
    { companyReplenishment: 0, personalReplenishment: 0, companyTransfer: 0 }, sales.cashSales, true);
  const closing: DailyClosing = {
    id: "daily_20260901", businessDate: day, status: "approved", sales, customers, nominations,
    submissionId: "submission", checksum: "a".repeat(64), updatedAt: day, submittedAtMs: Date.parse(day),
    casts: [{
      masterId: cast.id, posCastId: "pos", name: cast.name, kind: "regular", startTime: "20:00", endTime: "02:00",
      hours: 6, hourlyRate: 3500, honShimeiCount: 2, banaiShimeiCount: 1, dohanCount: 1, dohanBack: 3000,
      honShimeiSales: 150000, jonaiExtensionSales: 30000, drinkSales: 0, bottles: [], liquorCost: 0,
      beautyAllowance: 0, dailyPayment: 0, advancePayment: 0, transportFee: 0,
    }],
    staffWork: [], drivers: [], expenses: [], staffDailyPaymentTotal: 0,
    dispatchCastPayment: 0, dispatchStaffPayment: 0, dispatchFee: 0, liquorDeliveryAmount: 0,
    cash: calculateCash({ sales, cashFloat: 200000, expenses: 0, regularDailyPayments: 0, trialDailyPayments: 0,
      staffDailyPayments: 0, driverDailyPayments: 0, dispatchStaffPayment: 0, dispatchCastPayment: 0, dispatchFee: 0, actualClosingCash: 0, funding }),
    posSnapshot: {
      schema: "club-genesis-pos-closing", schemaVersion: 3, businessDate: day, status: "closed", sales, customers, nominations,
      submissionId: "submission", generatedAt: day, checksum: "a".repeat(64), checksumCanonicalization: "recursive-key-sort-v1",
      checksumAlgorithm: "sha256", castWork: [], castSales: [], transactions: [], enteredCasts: [], exitedCasts: [],
      trialCasts: [], rosterSnapshot: { casts: [], complete: true, capturedAt: day }, lifecycleEvents: [],
    },
  };
  return {
    casts: [{ ...cast }, { ...cast, id: "zero", name: "退店", status: "departed", departedAt: day },
      { ...cast, id: "trial", name: "体入のみ", status: "trial", trialDate: day }],
    archivedCasts: [], staff: [], archivedStaff: [], drivers: [], introducers: [], liquor: [],
    closings: [closing], adjustments: [structuredClone(adjustments)], cashFloat: 200000,
    introducerEntryEvents: [], introducerDeletionCommits: [], introducerMonthEvents: [], monthStates: [], monthSnapshots: [],
  };
}

function closed(data: AccountingWorkspaceData) {
  const results = calculateMonthlyAccounting(data, month, adjustments);
  const snapshot = buildMonthlySnapshot(month, 2, "fingerprint", adjustments, results, data.closings, "非公開の担当者", day,
    buildCastSalesRankingRoster(results, data.casts, month));
  data.monthSnapshots.push(snapshot);
  data.monthStates.push({ month, status: "closed", currentSnapshotRevision: 2, revision: 2, updatedAt: day, updatedBy: "担当" });
  return snapshot;
}

describe("店舗に渡す売上順位表", () => {
  it("追加売上を含む経理の順位表と一致し、報酬・時給・日次・名目は返さない", () => {
    const data = fixture();
    const before = structuredClone(data);
    const response = shopRanking(data, month);
    const results = calculateMonthlyAccounting(data, month, adjustments);
    expect(response).toEqual({ month, status: "open", ranking: buildCastSalesRanking(results, month,
      buildCastSalesRankingRoster(results, data.casts, month)) });
    expect(response.ranking?.rows[0]).toEqual({
      rank: 1, id: cast.id, name: cast.name, honShimeiSales: 150000, jonaiExtensionSales: 30000, additionalSales: 90000,
      totalSales: 270000, honShimeiCount: 2, banaiShimeiCount: 1, dohanCount: 1, hours: 6,
    });
    expect(response.ranking?.rows.map((row) => row.name)).toEqual(["あい", "退店"]);
    expect(JSON.stringify(response)).not.toMatch(/非公開|体入のみ|3500|33333|800000|2026-09-01|cash|staff|hourlyRate/);
    expect(data).toEqual(before);
  });

  it("経理入力がない月は承認済み売上で、出勤がない月は0円で出力できる", () => {
    const data = fixture();
    data.adjustments = [];
    expect(shopRanking(data, month).ranking?.rows.map((row) => row.totalSales)).toEqual([180000, 0]);
    data.closings = [];
    expect(shopRanking(data, month).ranking?.rows.map((row) => row.totalSales)).toEqual([0, 0]);
  });

  it.each(["submitted", "returned", "withdrawn"] as const)("現金の警告が出る%sの日次がある場合は経理と同じく出力しない", (status) => {
    const data = fixture();
    data.adjustments = [];
    data.closings[0].status = status;
    expect(shopRanking(data, month)).toEqual({ month, status: "unavailable" });
  });

  it("確定版の原本・名簿のみを参照し、旧名簿を現在のマスタで補わない", () => {
    const data = fixture();
    const snapshot = closed(data);
    data.casts[0].name = "後日変更";
    data.closings = [];
    data.adjustments = [];
    const response = shopRanking(data, month);
    expect(response.status).toBe("closed");
    expect(response.ranking?.rows.map((row) => [row.name, row.totalSales])).toEqual([["あい", 270000], ["退店", 0]]);
    expect(JSON.stringify(response)).not.toMatch(/後日変更|非公開/);
    delete snapshot.castSalesRankingRoster;
    expect(shopRanking(data, month).ranking).toMatchObject({ rosterMissing: true, rows: [{ id: cast.id }] });
    snapshot.revision = 1;
    expect(shopRanking(data, month)).toEqual({ month, status: "unavailable" });
  });

  it("確定処理中・不正な月・内部エラーでは情報を出さない", () => {
    const data = fixture();
    expect(shopRanking(data, "非公開")).toEqual({ month: "", status: "unavailable" });
    const snapshot = closed(data);
    data.monthStates[0].status = "closing";
    expect(shopRanking(data, month)).toEqual({ month, status: "closing" });
    data.monthStates[0].status = "closed";
    snapshot.warnings.push("非公開の報酬情報");
    expect(shopRanking(data, month)).toEqual({ month, status: "unavailable" });
    snapshot.warnings = [];
    snapshot.castSalesReports[0].totals.totalSales += 1;
    expect(shopRanking(data, month)).toEqual({ month, status: "unavailable" });
  });

  it("未確定の原本に不整合があれば送信対象から個人名・警告内容を除く", () => {
    const data = fixture();
    data.closings[0].integrityIssues = ["非公開の支払情報"];
    expect(shopRanking(data, month)).toEqual({ month, status: "unavailable" });
  });
});
