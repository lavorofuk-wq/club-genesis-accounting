import { assertEntryInstallments, validPaymentAdvisories } from "./entry-installments";
import {
  calculateCastRewards,
  calculateCastSalesReports,
  calculateDriverPayroll,
  calculateDailyHourlyPay,
  castIdentityForMonth,
  castIntroducerOverrideForAccounting,
  castMasterIdentityForMonth,
  compareDailyClosingSubmissionOrder,
  compareIntroducerMonthEventEffectiveOrder,
  dailyClosingSubmissionOrderValue,
  findUnclassifiedLegacyBottles,
  hasDailyClosingSubmissionOrder,
  hoursBetweenQuarter,
  introducerMonthEventEffectiveOrderValue,
  introducerSalesBase,
  japanMonthFromTimestamp,
} from "./gms";
import type {
  AccountingExpenseInput,
  CastRecord,
  CastReward,
  CastSalesReport,
  DailyClosing,
  DailyHourlyPay,
  DriverPayrollRow,
  IntroducerDeletionCommit,
  IntroducerFeeType,
  IntroducerMonthEvent,
  MonthlyAdjustments,
  StaffRecord,
  WorkspaceData,
} from "./gms";
import { consumptionTaxForSales, validateAccountingExpenseInputs, validateConsumptionTaxRate } from "./accounting-expenses";
import { cashLedgerIssues, summarizeCashFunding, type CashFundingSummary } from "./cash-funding";
import { STAFF_MONTHLY_RATES_START_MONTH, staffMonthlyRateForMonth } from "./staff-rates";
import { sha256Hex } from "../lib/crypto-compat";
import { resolveCastAccountingInputs, normalizeCastAccountingInputs, castAccountingInputTotals } from "./cast-accounting-inputs";
import { applyTransport, normalizeTransportMonth } from "./transport";
import { applyBeautyAllowances, normalizeBeautyMonth } from "./beauty-allowance";
import { normalizeCastSalesRankingRoster, type CastSalesRankingRoster } from "./cast-sales-ranking";
import { calculateCastWithholding } from "./cast-withholding";
import { calculateEmployeePayments, normalizeDailyEmployeePayments, normalizeEmployeePaymentsSummary, supportsEmployeePaymentsSnapshot, type EmployeePaymentsSummary } from "./employee-payments";

export const MONTHLY_CALCULATION_VERSION = "2.59.0";
export const MONTHLY_SNAPSHOT_SCHEMA_VERSION = 3 as const;

export type IntroducerEntryEvent = {
  id: string;
  month: string;
  hiredAt: string;
  castId: string;
  castName: string;
  introducerId: string;
  introducerName: string;
  feeType?: IntroducerFeeType;
  amount: number;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
};

export type IntroducerPaymentRow = {
  id: string;
  /** 旧確定データには未保存。新規計算では集約用の人物IDを明示する。 */
  introducerId?: string;
  castId?: string;
  introducer: string;
  cast: string;
  feeType: string;
  honShimeiLiquorCost: number;
  salesBase: number;
  salesFee: number;
  grossBase: number;
  grossFee: number;
  adopted: string;
  attendanceAdvisory: number;
  entryAdvisory: number;
  attendanceAdvisoryEnabled?: boolean;
  entryAdvisoryEnabled?: boolean;
  entryInstallment?: { total: number; remaining: number; index: number; count: number };
  advisory: number;
  total: number;
};

export type StaffHourlySource = {
  businessDate: string;
  staffId: string;
  kind: "regular" | "trial";
  hours: number;
  hourlyRate: number;
};

export type StaffPayrollRow = {
  id: string;
  name: string;
  hours: number;
  hourly: number;
  /** 旧確定月では未保存。新形式では当日勤務から算出した1円単位の日額を保持する。 */
  hourlyByDay?: DailyHourlyPay[];
  /** 2.25以降は月度単価適用後の計算基準も保存し、確定後のマスタ変更から独立させる。 */
  hourlySources?: StaffHourlySource[];
  sales: number;
  bottle: number;
  gross: number;
  daily: number;
  net: number;
};

export type MonthlyExpenseSummary = {
  byCategory: Record<string, number>;
  dailyExpenseTotal: number;
  /** 2.43以降の経理追加入力。店舗経費byCategoryとは分離する。 */
  accountingExpenseInputs?: AccountingExpenseInput[];
  accountingExpenseTotal?: number;
  /** 月額合計売上×税率（1円未満切捨て）。2.43は固定3%。 */
  consumptionTax?: number;
  /** 2.44以降は確定時の月別税率を保存。旧確定へ補完しない。 */
  consumptionTaxRate?: number;
  dispatchCast: number;
  dispatchStaff: number;
  dispatchFee: number;
  dispatchTotal: number;
  liquorDelivery: number;
  fixed: number;
  cardFee: number;
  total: number;
};

export type MonthlySalesSummary = {
  cash: number;
  card: number;
  total: number;
};

export type MonthlyBalanceSummary = {
  cast: number;
  introducer: number;
  staff: number;
  driver: number;
  expenses: number;
  totalCosts: number;
  profit: number;
};

export type MonthlyAccountingResults = {
  approvedDays: number;
  castSalesReports: CastSalesReport[];
  castRewards: CastReward[];
  introducerPayments: IntroducerPaymentRow[];
  staffPayroll: StaffPayrollRow[];
  /** 社員は給与を計算しない。手当と日払いをそれぞれ独立して保存する。旧確定には補完しない。 */
  employeePayments?: EmployeePaymentsSummary;
  driverPayroll: DriverPayrollRow[];
  expenses: MonthlyExpenseSummary;
  sales: MonthlySalesSummary;
  balance: MonthlyBalanceSummary;
  /** 補充・返済・個人未返済残高。損益の売上・経費・利益へは含めない。旧確定月には存在しない。 */
  cashFunding?: CashFundingSummary;
  warnings: string[];
};

export type AccountingMonthState = {
  month: string;
  status: "open" | "closing" | "closed";
  revision: number;
  currentSnapshotRevision?: number;
  operationId?: string;
  closedAt?: string;
  closedBy?: string;
  reopenedAt?: string;
  reopenedBy?: string;
  updatedAt: string;
  updatedBy: string;
};

export type MonthlyAccountingSnapshot = MonthlyAccountingResults & {
  /** 売上順位表用の確定時名簿。旧確定には補完しない。 */
  castSalesRankingRoster?: CastSalesRankingRoster;
  /** schema 1は旧形式、2は10円報酬、3は日別時給1円・売上/バック10円。売上報酬は計算版2.50.1以降1円、旧版10円。 */
  schemaVersion: 1 | 2 | 3;
  calculationVersion: string;
  month: string;
  revision: number;
  sourceFingerprint: string;
  adjustmentsRevision: number;
  approvedClosings: Array<{ id: string; checksum: string; updatedAt: string }>;
  createdAt: string;
  createdBy: string;
};

export type AccountingWorkspaceData = WorkspaceData & {
  archivedCasts: CastRecord[];
  archivedStaff: StaffRecord[];
  introducerEntryEvents: IntroducerEntryEvent[];
  introducerDeletionCommits: IntroducerDeletionCommit[];
  introducerMonthEvents: IntroducerMonthEvent[];
  monthStates: AccountingMonthState[];
  monthSnapshots: MonthlyAccountingSnapshot[];
};

const snapshotList = <T>(value: unknown): T[] => {
  if (Array.isArray(value)) return value.filter((row): row is T => row !== null && row !== undefined);
  if (value && typeof value === "object") return Object.values(value as Record<string, T>).filter((row): row is T => row !== null && row !== undefined);
  return [];
};

const snapshotObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const snapshotNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const snapshotNonNegative = (value: unknown): value is number => snapshotNumber(value) && value >= 0;
const snapshotInteger = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
const snapshotTenYen = (value: unknown) => snapshotInteger(value) && Number(value) % 10 === 0;
const supportsTenYenSnapshot = (value: string) => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!match) return false;
  const [major, minor] = match.slice(1).map(Number);
  // Ver2.13.0で確定済みのschema 2も、当時の金額を変えずに互換読込する。
  // 新規保存の最低versionはFirebase Rules側で別途2.13.1へ限定する。
  return major > 2 || (major === 2 && minor >= 13);
};
const supportsDailyHourlyYenSnapshot = (value: string) => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!match) return false;
  const [major, minor] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && minor >= 20);
};
/** 売上報酬の途中丸め廃止・最終1円切捨てを導入した計算版。旧確定は従来の単位を保持する。 */
export const supportsSalesRewardYenSnapshot = (value: string) => {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && (minor > 50 || (minor === 50 && patch >= 1)));
};
const snapshotSalesRewardBase = (value: unknown) => snapshotNonNegative(value) && value <= Number.MAX_SAFE_INTEGER;
/** 新計算版だけ自動源泉税の一致を検証する。旧確定の手入力税額は再計算しない。 */
export const supportsAutomaticCastWithholdingSnapshot = (value: string) => {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  if (!match) return false;
  const [major, minor] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && minor >= 51);
};
function validSnapshotAutomaticCastWithholding(item: Record<string, unknown>, month: string): boolean {
  if (item.trialOnly === true) return true;
  try {
    return snapshotInteger(item.withholding) && snapshotNonNegative(item.grossPay)
      && item.withholding === calculateCastWithholding(item.grossPay, month);
  } catch { return false; }
}
const requiresCashFundingSnapshot = (value: string) => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!match) return false;
  const [major, minor] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && minor >= 21);
};
export const requiresCompleteCashFundingSnapshot = (value: string) => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!match) return false;
  const [major, minor] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && minor >= 22);
};
export const supportsMonthlyStaffRatesSnapshot = (value: string) => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!match) return false;
  const [major, minor] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && minor >= 25);
};
const requiresTransportSnapshot = (value: string) => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  return Boolean(match && (Number(match[1]) > 2 || Number(match[1]) === 2 && Number(match[2]) >= 49));
};

const requiresCastDailyPaymentsSnapshot = (value: string) => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!match) return false;
  const [major, minor] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && minor >= 39);
};
export const requiresAccountingExpensesSnapshot = (value: string) => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!match) return false;
  const [major, minor] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && minor >= 43);
};
export const requiresConsumptionTaxRateSnapshot = (value: string) => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!match) return false;
  const [major, minor] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && minor >= 44);
};
const snapshotMillisecondsInstant = (value: unknown) => {
  if (!snapshotInteger(value)) return undefined;
  const date = new Date(Number(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
};
const snapshotString = (value: unknown) => typeof value === "string" && value.length > 0;
const snapshotIsoInstant = (value: unknown): value is string => typeof value === "string"
  && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/.test(value)
  && !Number.isNaN(Date.parse(value))
  && new Date(value).toISOString() === value;
const instantValue = (value: string | undefined) => {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
};
const snapshotDateInMonth = (value: unknown, month: string) => typeof value === "string"
  && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(value)
  && value.startsWith(`${month}-`);
const allSnapshotNumbers = (row: Record<string, unknown>, keys: string[], allowNegative = false) =>
  keys.every((key) => allowNegative ? snapshotNumber(row[key]) : snapshotNonNegative(row[key]));

const castSalesNumberKeys = [
  "hours", "honShimeiSales", "jonaiExtensionSales", "totalSales", "honShimeiLiquorCost",
  "jonaiExtensionLiquorCost", "totalLiquorCost", "honShimeiCount", "banaiShimeiCount",
  "nominationCount", "dohanCount", "backTotal", "beautyAllowance",
];

function normalizeSnapshotBacks(value: unknown, requireTenYen: boolean) {
  const keys = new Set(["honShimei", "banaiShimei", "dohan", "bottle", "drink"]);
  const rows = snapshotList<unknown>(value);
  if (rows.some((item) => !snapshotObject(item) || !keys.has(String(item.key || ""))
    || !snapshotString(item.label) || !snapshotInteger(item.amount)
    || (requireTenYen && !snapshotTenYen(item.amount)))) return undefined;
  return rows as CastSalesReport["days"][number]["backs"];
}

function normalizeSnapshotBottles(value: unknown) {
  const rows = snapshotList<unknown>(value);
  if (rows.some((item) => !snapshotObject(item) || !snapshotString(item.name)
    || !snapshotNonNegative(item.quantity) || Number(item.quantity) <= 0)) return undefined;
  return rows as CastSalesReport["days"][number]["bottles"];
}

function validSnapshotBottleBackByKind(
  value: unknown,
  backs: CastSalesReport["totals"]["backs"],
  requireTenYen: boolean,
) {
  // 過去の確定データは合計のみ。読込時に種類別金額を推定しない。
  if (value === undefined) return true;
  return snapshotObject(value) && snapshotInteger(value.keepBottle) && snapshotInteger(value.champagneWine)
    && (!requireTenYen || (snapshotTenYen(value.keepBottle) && snapshotTenYen(value.champagneWine)))
    && Number(value.keepBottle) + Number(value.champagneWine)
      === backs.filter((back) => back.key === "bottle").reduce((sum, back) => sum + back.amount, 0);
}

const additionalCastKeys = ["additionalSales", "additionalAllowance", "additionalTransportFee"] as const;

function validSnapshotCastAdditions(row: Record<string, unknown>) {
  return additionalCastKeys.every((key) => row[key] === undefined || snapshotInteger(row[key]))
    && (row.additionalSales === undefined || Number(row.additionalSales) % 10 === 0)
    && (row.additionalTransportFee === undefined || Number(row.additionalTransportFee) % 500 === 0);
}

/** 確定後は入力日付を再解決せず、保存済みの名目・金額・割当日を検証して保持する。 */
function normalizeSnapshotCastInputs(row: Record<string, unknown>, month: string, castId: string, businessDate?: string) {
  if (!validSnapshotCastAdditions(row)) throw new Error("キャスト追加金額が不正です。");
  if (row.accountingInputs === undefined) {
    if (additionalCastKeys.some((key) => Number(row[key] || 0) !== 0)) throw new Error("キャスト追加金額の保存明細がありません。");
    return undefined;
  }
  if (!Array.isArray(row.accountingInputs) && !snapshotObject(row.accountingInputs)) throw new Error("キャスト入力明細の形式が不正です。");
  const inputs = normalizeCastAccountingInputs(snapshotList(row.accountingInputs));
  if (inputs.some((input) => input.castId !== castId || !snapshotDateInMonth(input.businessDate, month)
    || businessDate !== undefined && input.businessDate !== businessDate)) throw new Error("キャスト入力明細の人物・日付が一致しません。");
  const totals = castAccountingInputTotals(inputs);
  if (additionalCastKeys.some((key) => totals[key] !== Number(row[key] || 0))) throw new Error("キャスト入力明細の金額が一致しません。");
  return inputs as NonNullable<CastSalesReport["days"][number]["accountingInputs"]>;
}

const castDailyPaymentKeys = ["dailyPayment", "advancePayment"] as const;
const snapshotPaymentAmount = (value: unknown): value is number => snapshotNonNegative(value) && value <= Number.MAX_SAFE_INTEGER;
const sameSnapshotPaymentAmount = (actual: unknown, expected: number) => snapshotPaymentAmount(actual)
  && snapshotPaymentAmount(expected)
  && (actual === expected || (!Number.isInteger(actual) || !Number.isInteger(expected))
    && Math.abs(actual - expected) <= Math.min(0.000001, Number.EPSILON * Math.max(1, actual, expected) * 8));

/** 原額を丸めず保持する。旧確定の全欠損だけを許容し、部分欠損を0円扱いしない。 */
function validSnapshotCastDailyPayments(report: CastSalesReport, required: boolean) {
  const rows = [...report.days, report.totals];
  if (!rows.some((row) => castDailyPaymentKeys.some((key) => row[key] !== undefined))) return !required;
  return rows.every((row) => castDailyPaymentKeys.every((key) => snapshotPaymentAmount(row[key])))
    && castDailyPaymentKeys.every((key) => sameSnapshotPaymentAmount(report.totals[key],
      report.days.reduce((sum, day) => sum + day[key]!, 0)));
}

function normalizeSnapshotCastSales(value: unknown, month: string, requireTenYen: boolean, requireDailyPayments: boolean, requireTransport: boolean): CastSalesReport[] | undefined {
  const tenYenKeys = ["honShimeiSales", "jonaiExtensionSales", "totalSales", "backTotal"];
  const reports = snapshotList<unknown>(value);
  const normalized: CastSalesReport[] = [];
  for (const item of reports) {
    if (!snapshotObject(item) || !snapshotString(item.id) || !snapshotString(item.name)
      || !snapshotInteger(item.attendanceDays) || Number(item.attendanceDays) <= 0 || !snapshotObject(item.totals)) return undefined;
    const days: CastSalesReport["days"] = [];
    for (const day of snapshotList<unknown>(item.days)) {
      if (!snapshotObject(day) || !snapshotDateInMonth(day.businessDate, month)
        || !snapshotString(day.startTime) || !snapshotString(day.endTime)
        || !allSnapshotNumbers(day, castSalesNumberKeys)) return undefined;
      const backs = normalizeSnapshotBacks(day.backs, requireTenYen);
      const bottles = normalizeSnapshotBottles(day.bottles);
      let accountingInputs: CastSalesReport["days"][number]["accountingInputs"];
      try { accountingInputs = normalizeSnapshotCastInputs(day, month, item.id as string, day.businessDate as string); } catch { return undefined; }
      if (!backs || !bottles || day.totalSales !== Number(day.honShimeiSales) + Number(day.jonaiExtensionSales) + Number(day.additionalSales || 0)
        || (requireTenYen && !tenYenKeys.every((key) => snapshotTenYen(day[key])))
        || day.totalLiquorCost !== Number(day.honShimeiLiquorCost) + Number(day.jonaiExtensionLiquorCost)
        || day.backTotal !== backs.reduce((sum, back) => sum + back.amount, 0)
        || !validSnapshotBottleBackByKind(day.bottleBackByKind, backs, requireTenYen)) return undefined;
      days.push({ ...(day as unknown as CastSalesReport["days"][number]), backs, bottles,
        ...(accountingInputs === undefined ? {} : { accountingInputs }) });
    }
    const totals = item.totals;
    const backs = normalizeSnapshotBacks(totals.backs, requireTenYen);
    const bottles = normalizeSnapshotBottles(totals.bottles);
    let accountingInputs: CastSalesReport["totals"]["accountingInputs"];
    try { accountingInputs = normalizeSnapshotCastInputs(totals, month, item.id as string); } catch { return undefined; }
    const dailyInputs = days.flatMap((day) => day.accountingInputs || []);
    if (new Set(dailyInputs.map((input) => input.id)).size !== dailyInputs.length
      || additionalCastKeys.some((key) => Number(totals[key] || 0) !== days.reduce((sum, day) => sum + Number(day[key] || 0), 0))
      || JSON.stringify([...(accountingInputs || [])].sort((a, b) => a.id.localeCompare(b.id)))
        !== JSON.stringify([...dailyInputs].sort((a, b) => a.id.localeCompare(b.id)))) return undefined;
    if (!backs || !bottles || !snapshotInteger(totals.attendanceDays) || Number(totals.attendanceDays) <= 0 || days.length === 0
      || !allSnapshotNumbers(totals, castSalesNumberKeys)
      || (requireTenYen && !tenYenKeys.every((key) => snapshotTenYen(totals[key])))
      || totals.totalSales !== Number(totals.honShimeiSales) + Number(totals.jonaiExtensionSales) + Number(totals.additionalSales || 0)
      || totals.totalLiquorCost !== Number(totals.honShimeiLiquorCost) + Number(totals.jonaiExtensionLiquorCost)
      || totals.backTotal !== backs.reduce((sum, back) => sum + back.amount, 0)
      || !validSnapshotBottleBackByKind(totals.bottleBackByKind, backs, requireTenYen)
      || item.attendanceDays !== totals.attendanceDays
      || item.attendanceDays !== new Set(days.map((day) => day.businessDate)).size) return undefined;
    const report: CastSalesReport = {
      ...(item as unknown as CastSalesReport),
      days,
      totals: { ...(totals as unknown as CastSalesReport["totals"]), backs, bottles,
        ...(accountingInputs === undefined ? {} : { accountingInputs }) },
    };
    if (!validSnapshotCastDailyPayments(report, requireDailyPayments)) return undefined;
    const transportRows = [...report.days, report.totals];
    if (requireTransport || transportRows.some((day) => day.transportFee !== undefined)) {
      if (!transportRows.every((day) => snapshotPaymentAmount(day.transportFee))
        || !sameSnapshotPaymentAmount(report.totals.transportFee, report.days.reduce((sum, day) => sum + day.transportFee!, 0))) return undefined;
    }
    normalized.push(report);
  }
  return normalized;
}

function validSnapshotRows(value: unknown, stringKeys: string[], numericKeys: string[], options?: {
  integerKeys?: string[];
  booleanKeys?: string[];
  allowNegativeKeys?: string[];
}) {
  const rows = snapshotList<unknown>(value);
  const valid = rows.every((item) => snapshotObject(item)
    && stringKeys.every((key) => snapshotString(item[key]))
    && numericKeys.every((key) => snapshotNonNegative(item[key]))
    && (options?.integerKeys || []).every((key) => snapshotInteger(item[key]))
    && (options?.booleanKeys || []).every((key) => typeof item[key] === "boolean")
    && (options?.allowNegativeKeys || []).every((key) => snapshotNumber(item[key])));
  return valid ? rows : undefined;
}

/** 日額は再計算せず、保存された1円額・営業日・時間・月額の整合だけを検証する。 */
function normalizeSnapshotHourlyRows(
  values: unknown[] | undefined, month: string, payKey: "hourlyPay" | "hourly", reports?: CastSalesReport[],
): Record<string, unknown>[] | undefined {
  if (!values) return undefined;
  const normalized: Record<string, unknown>[] = [];
  for (const item of values) {
    if (!snapshotObject(item) || !snapshotInteger(item[payKey])
      || (!Array.isArray(item.hourlyByDay) && !snapshotObject(item.hourlyByDay))) return undefined;
    const days = snapshotList<unknown>(item.hourlyByDay);
    if (days.length === 0 || days.some((day) => !snapshotObject(day)
      || !snapshotDateInMonth(day.businessDate, month) || !snapshotNonNegative(day.hours)
      || !Number.isSafeInteger(Number(day.hours) * 4) || !snapshotInteger(day.amount))) return undefined;
    const hourlyByDay = (days as DailyHourlyPay[]).map((day) => ({ ...day }));
    if (new Set(hourlyByDay.map((day) => day.businessDate)).size !== hourlyByDay.length
      || hourlyByDay.reduce((sum, day) => sum + day.amount, 0) !== item[payKey]
      || hourlyByDay.reduce((sum, day) => sum + day.hours, 0) !== item.hours) return undefined;
    if (payKey === "hourlyPay") {
      const report = reports?.find((row) => row.id === item.id);
      if (!report) return undefined;
      const hoursByDate = new Map<string, number>();
      for (const source of report.days) {
        hoursByDate.set(source.businessDate, (hoursByDate.get(source.businessDate) || 0) + source.hours);
      }
      if (hoursByDate.size !== hourlyByDay.length
        || !hourlyByDay.every((day) => hoursByDate.get(day.businessDate) === day.hours)) return undefined;
    }
    normalized.push({ ...item, hourlyByDay });
  }
  return normalized;
}

/** 確定済み月度時給は現在マスタで再計算せず、保存した適用単価と日額だけを突合する。 */
function normalizeSnapshotStaffHourlySources(values: Record<string, unknown>[] | undefined, month: string) {
  if (!values) return undefined;
  const normalized: Record<string, unknown>[] = [];
  for (const item of values) {
    if (!Array.isArray(item.hourlySources) && !snapshotObject(item.hourlySources)) return undefined;
    const sources = snapshotList<unknown>(item.hourlySources);
    if (!sources.length || sources.some((source) => !snapshotObject(source)
      || !snapshotDateInMonth(source.businessDate, month) || !snapshotString(source.staffId)
      || (source.kind !== "regular" && source.kind !== "trial")
      || !snapshotNonNegative(source.hours) || !Number.isSafeInteger(Number(source.hours) * 4)
      || !snapshotInteger(source.hourlyRate) || Number(source.hourlyRate) <= 0)) return undefined;
    const hourlySources = (sources as StaffHourlySource[]).map((source) => ({ ...source }));
    if (new Set(hourlySources.map((source) => `${source.businessDate}/${source.staffId}`)).size !== hourlySources.length) return undefined;
    const calculated = calculateDailyHourlyPay(hourlySources);
    const saved = item.hourlyByDay as DailyHourlyPay[];
    if (calculated.length !== saved.length || !calculated.every((day) => saved.some((value) =>
      value.businessDate === day.businessDate && value.hours === day.hours && value.amount === day.amount))) return undefined;
    normalized.push({ ...item, hourlySources });
  }
  return normalized;
}

function validSnapshotCashFunding(value: unknown, approvedDays: number): value is CashFundingSummary {
  if (!snapshotObject(value)) return false;
  const nonNegativeKeys = ["managedDays", "openingPersonalDebt", "companyReplenishment", "personalReplenishment", "companyTransfer", "personalRepayment", "closingPersonalDebt"];
  if (!nonNegativeKeys.every((key) => snapshotInteger(value[key])) || !Number.isSafeInteger(value.netCashMovement)
    || Number(value.managedDays) > approvedDays) return false;
  if (value.managedDays === 0 && ["companyReplenishment", "personalReplenishment", "companyTransfer", "personalRepayment"].some((key) => value[key] !== 0)) return false;
  return value.netCashMovement === Number(value.companyReplenishment) + Number(value.personalReplenishment)
    + Number(value.companyTransfer) - Number(value.personalRepayment)
    && value.closingPersonalDebt === Number(value.openingPersonalDebt) + Number(value.personalReplenishment) - Number(value.personalRepayment);
}

/** Firebase境界で月次スナップショットを検証し、空配列がオブジェクト化された場合も復元する。 */
export function normalizeMonthlyAccountingSnapshot(
  value: unknown,
  pathMonth: string,
  pathRevision: number,
): MonthlyAccountingSnapshot | undefined {
  if (!snapshotObject(value)) return undefined;
  const row = value as unknown as MonthlyAccountingSnapshot;
  let castSalesRankingRoster: CastSalesRankingRoster | undefined;
  try {
    if (row.castSalesRankingRoster !== undefined) castSalesRankingRoster = normalizeCastSalesRankingRoster(row.castSalesRankingRoster);
  } catch { return undefined; }
  if (row.castSalesRankingRoster !== undefined && castSalesRankingRoster === undefined) return undefined;
  if ((row.schemaVersion !== 1 && row.schemaVersion !== 2 && row.schemaVersion !== 3) || row.month !== pathMonth || row.revision !== pathRevision
    || !Number.isSafeInteger(pathRevision) || pathRevision <= 0
    || typeof row.calculationVersion !== "string" || !row.calculationVersion
    || (row.schemaVersion === 2 && !supportsTenYenSnapshot(row.calculationVersion))
    || (row.schemaVersion === 3 && !supportsDailyHourlyYenSnapshot(row.calculationVersion))
    || !/^[0-9a-f]{64}$/.test(String(row.sourceFingerprint || ""))
    || !Number.isSafeInteger(row.adjustmentsRevision) || row.adjustmentsRevision < 0
    || typeof row.createdAt !== "string" || typeof row.createdBy !== "string") return undefined;
  if (!snapshotObject(row.expenses) || !snapshotObject(row.sales) || !snapshotObject(row.balance)) return undefined;
  if (![row.approvedDays, row.expenses.dailyExpenseTotal, row.expenses.dispatchCast,
    row.expenses.dispatchStaff, row.expenses.dispatchFee, row.expenses.dispatchTotal,
    row.expenses.liquorDelivery, row.expenses.fixed, row.expenses.cardFee, row.expenses.total,
    row.sales.cash, row.sales.card, row.sales.total,
    row.balance.cast, row.balance.introducer, row.balance.staff, row.balance.driver,
    row.balance.expenses, row.balance.totalCosts, row.balance.profit].every(snapshotNumber)) return undefined;
  const requiresTaxRate = requiresConsumptionTaxRateSnapshot(row.calculationVersion);
  if (requiresTaxRate ? row.expenses.consumptionTaxRate === undefined : row.expenses.consumptionTaxRate !== undefined) return undefined;
  let consumptionTaxRate: number;
  try { consumptionTaxRate = validateConsumptionTaxRate(row.expenses.consumptionTaxRate); } catch { return undefined; }
  const hasAccountingExpenses = requiresAccountingExpensesSnapshot(row.calculationVersion)
    || row.expenses.accountingExpenseInputs !== undefined || row.expenses.accountingExpenseTotal !== undefined || row.expenses.consumptionTax !== undefined;
  if (hasAccountingExpenses && !requiresAccountingExpensesSnapshot(row.calculationVersion)) return undefined;
  let accountingExpenseInputs: AccountingExpenseInput[] | undefined;
  if (hasAccountingExpenses) {
    if (!snapshotInteger(row.expenses.accountingExpenseTotal) || !snapshotInteger(row.expenses.consumptionTax)) return undefined;
    // Firebaseは空配列を保存しないため、合計0円の空明細だけは欠損を復元できる。
    if (row.expenses.accountingExpenseInputs === undefined && row.expenses.accountingExpenseTotal !== 0) return undefined;
    try {
      if (row.expenses.accountingExpenseInputs !== undefined && !Array.isArray(row.expenses.accountingExpenseInputs)
        && !snapshotObject(row.expenses.accountingExpenseInputs)) return undefined;
      accountingExpenseInputs = validateAccountingExpenseInputs(snapshotList(row.expenses.accountingExpenseInputs), pathMonth);
      if (row.expenses.accountingExpenseTotal !== accountingExpenseInputs.reduce((sum, input) => sum + input.amount, 0)
        || row.expenses.consumptionTax !== consumptionTaxForSales(row.sales.total, consumptionTaxRate)) return undefined;
    } catch { return undefined; }
  }
  if ((row.schemaVersion === 3 && requiresCashFundingSnapshot(row.calculationVersion) || row.cashFunding !== undefined)
    && !validSnapshotCashFunding(row.cashFunding, row.approvedDays)) return undefined;
  if (requiresCompleteCashFundingSnapshot(row.calculationVersion) && row.cashFunding?.managedDays !== row.approvedDays) return undefined;

  const requireTenYen = row.schemaVersion >= 2;
  const requireDailyHourlyYen = row.schemaVersion === 3;
  const requireSalesRewardYen = row.schemaVersion === 3 && supportsSalesRewardYenSnapshot(row.calculationVersion);
  const requireAutomaticWithholding = row.schemaVersion === 3 && supportsAutomaticCastWithholdingSnapshot(row.calculationVersion);
  const castSalesReports = normalizeSnapshotCastSales(row.castSalesReports, pathMonth, requireTenYen,
    requiresCastDailyPaymentsSnapshot(row.calculationVersion), requiresTransportSnapshot(row.calculationVersion));
  const storedCastRewards = validSnapshotRows(row.castRewards, ["id", "name", "adoptedSystem"], [
    "hours", "hourlyPay", "honShimeiSales", "jonaiExtensionSales", "liquorCost", "honShimeiLiquorCost",
    "honShimeiBack", "banaiShimeiBack", "dohanBack", "bottleBack", "drinkBack", "hourlyAndBack",
    "rewardRate", "salesRewardBase", "salesReward", "adoptedReward", "beautyAllowance", "grossPay",
    "dailyPayment", "advancePayment", "transportFee", "withholding",
  ], {
    integerKeys: ["days", "advisoryDays", "bottleBack", "drinkBack", "hourlyAndBack"],
    booleanKeys: ["trialOnly"],
    allowNegativeKeys: ["netPay"],
  });
  const castRewards = (requireDailyHourlyYen
    ? normalizeSnapshotHourlyRows(storedCastRewards, pathMonth, "hourlyPay", castSalesReports)
    : storedCastRewards)?.map((item) => snapshotObject(item) ? { ...item } : item);
  const hasCastInputs = castRewards?.some((item) => snapshotObject(item) && additionalCastKeys.some((key) => item[key] !== undefined))
    || castSalesReports?.some((report) => report.totals.accountingInputs !== undefined
      || report.days.some((day) => day.accountingInputs !== undefined));
  const version = /^(\d+)\.(\d+)\.(\d+)$/.exec(row.calculationVersion);
  if (hasCastInputs && (row.schemaVersion !== 3 || !version
    || !(Number(version[1]) > 2 || Number(version[1]) === 2 && Number(version[2]) >= 37))) return undefined;
  const introducerPayments = validSnapshotRows(row.introducerPayments,
    ["id", "introducer", "cast", "feeType", "adopted"],
    ["honShimeiLiquorCost", "salesBase", "salesFee", "grossBase", "grossFee", "attendanceAdvisory", "entryAdvisory", "advisory", "total"]);
  const storedStaffPayroll = validSnapshotRows(row.staffPayroll, ["id", "name"], ["hours", "hourly", "sales", "bottle", "gross", "daily"], { allowNegativeKeys: ["net"] });
  const dailyStaffPayroll = requireDailyHourlyYen
    ? normalizeSnapshotHourlyRows(storedStaffPayroll, pathMonth, "hourly") : storedStaffPayroll;
  const staffPayroll = requireDailyHourlyYen && supportsMonthlyStaffRatesSnapshot(row.calculationVersion)
    ? normalizeSnapshotStaffHourlySources(dailyStaffPayroll as Record<string, unknown>[] | undefined, pathMonth) : dailyStaffPayroll;
  let employeePayments: EmployeePaymentsSummary | undefined;
  if (supportsEmployeePaymentsSnapshot(row.calculationVersion)) {
    try { employeePayments = normalizeEmployeePaymentsSummary(row.employeePayments, pathMonth); }
    catch { return undefined; }
  } else if (row.employeePayments !== undefined) return undefined;
  const driverPayroll = validSnapshotRows(row.driverPayroll, ["id", "name"], ["basic", "remote", "gross", "dailyPayment"], { integerKeys: ["days"], allowNegativeKeys: ["net"] });
  const approvedClosings = validSnapshotRows(row.approvedClosings, ["id", "checksum", "updatedAt"], []);
  const warnings = snapshotList<unknown>(row.warnings);
  const categoryValues = snapshotObject(row.expenses.byCategory) ? Object.values(row.expenses.byCategory) : [];
  const castRewardsValid = Boolean(castRewards?.every((item) => {
    if (!snapshotObject(item)) return false;
    const report = castSalesReports?.find((report) => report.id === item.id);
    if (report && castDailyPaymentKeys.some((key) => report.totals[key] !== undefined
      && !sameSnapshotPaymentAmount(report.totals[key], Number(item[key])))) return false;
    if (report?.totals.transportFee !== undefined && !sameSnapshotPaymentAmount(report.totals.transportFee, Number(item.transportFee))) return false;
    if (!validSnapshotCastAdditions(item) || additionalCastKeys.some((key) => Number(item[key] || 0) !== Number(report?.totals[key] || 0))
      || Number(item.additionalTransportFee || 0) > Number(item.transportFee)) return false;
    if (item.appliedHourlyRates !== undefined) {
      if (!Array.isArray(item.appliedHourlyRates) && !snapshotObject(item.appliedHourlyRates)) return false;
      const rates = snapshotList<unknown>(item.appliedHourlyRates);
      if (!rates.length || rates.some((rate) => !snapshotNonNegative(rate)) || new Set(rates).size !== rates.length) return false;
      item.appliedHourlyRates = rates;
    }
    return (!requireAutomaticWithholding || validSnapshotAutomaticCastWithholding(item, pathMonth))
      && (item.adoptedSystem === "hourlyAndBack" || item.adoptedSystem === "salesReward")
      && Number(item.rewardRate) <= 1
      && (!requireTenYen || [
        "honShimeiSales", "jonaiExtensionSales", "honShimeiBack", "banaiShimeiBack",
        "dohanBack", "bottleBack", "drinkBack",
      ].every((key) => snapshotTenYen(item[key])))
      && (!requireTenYen || (requireSalesRewardYen
        ? snapshotSalesRewardBase(item.salesRewardBase) && snapshotInteger(item.salesReward)
        : snapshotTenYen(item.salesRewardBase) && snapshotTenYen(item.salesReward)))
      && (!requireTenYen || ["hourlyPay", "hourlyAndBack", "adoptedReward"]
        .every((key) => requireDailyHourlyYen ? snapshotInteger(item[key]) : snapshotTenYen(item[key])))
      && item.hourlyAndBack === Number(item.hourlyPay) + Number(item.honShimeiBack) + Number(item.banaiShimeiBack)
        + Number(item.dohanBack) + Number(item.bottleBack) + Number(item.drinkBack)
      && item.adoptedReward === Math.max(Number(item.hourlyAndBack), Number(item.salesReward))
      && item.grossPay === Number(item.adoptedReward) + Number(item.beautyAllowance) + Number(item.additionalAllowance || 0)
      && item.netPay === Number(item.grossPay) - Number(item.dailyPayment) - Number(item.advancePayment)
        - Number(item.transportFee) - Number(item.withholding);
  }));
  const introducerPaymentsValid = Boolean(introducerPayments?.every((item) => snapshotObject(item)
    && validPaymentAdvisories(item)
    && ((item.introducerId === undefined && item.castId === undefined)
      || (snapshotString(item.introducerId) && snapshotString(item.castId)
        && item.id === `${item.introducerId}_${item.castId}`))
    && item.advisory === Number(item.attendanceAdvisory) + Number(item.entryAdvisory)
    && Number(item.total) >= Number(item.advisory)));
  const staffPayrollValid = Boolean(staffPayroll?.every((item) => snapshotObject(item)
    && item.gross === Number(item.hourly) + Number(item.sales) + Number(item.bottle)
    && item.net === Number(item.gross) - Number(item.daily)));
  const driverPayrollValid = Boolean(driverPayroll?.every((item) => snapshotObject(item)
    && item.gross === Number(item.basic) + Number(item.remote)
    && item.net === Number(item.gross) - Number(item.dailyPayment)));
  if (!castSalesReports || !castRewards || !introducerPayments || !staffPayroll || !driverPayroll || !approvedClosings
    || !castRewardsValid || !introducerPaymentsValid || !staffPayrollValid || !driverPayrollValid
    || (employeePayments !== undefined && (employeePayments.rows.some((employee) => staffPayroll.some((staff) => snapshotObject(staff) && staff.id === employee.id))
      || !sameSnapshotPaymentAmount(row.balance.staff, staffPayroll.reduce<number>((sum, staff) => sum + (snapshotObject(staff) ? Number(staff.gross) : 0), 0) + employeePayments.allowanceTotal)))
    || warnings.some((warning) => typeof warning !== "string")
    || categoryValues.some((amount) => !snapshotNonNegative(amount))
    || row.approvedDays !== approvedClosings.length
    || row.sales.total !== row.sales.cash + row.sales.card
    || row.expenses.dispatchTotal !== row.expenses.dispatchCast + row.expenses.dispatchStaff + row.expenses.dispatchFee
    || row.expenses.total !== row.expenses.dailyExpenseTotal + row.expenses.dispatchTotal + row.expenses.liquorDelivery + row.expenses.fixed + row.expenses.cardFee
      + (row.expenses.accountingExpenseTotal ?? 0) + (row.expenses.consumptionTax ?? 0)
    || row.balance.expenses !== row.expenses.total
    || row.balance.totalCosts !== row.balance.cast + row.balance.introducer + row.balance.staff + row.balance.driver + row.balance.expenses
    || row.balance.profit !== row.sales.total - row.balance.totalCosts) return undefined;

  return {
    ...row,
    revision: pathRevision,
    ...(castSalesRankingRoster === undefined ? {} : { castSalesRankingRoster }),
    castSalesReports,
    castRewards: castRewards as CastReward[],
    introducerPayments: introducerPayments as IntroducerPaymentRow[],
    staffPayroll: staffPayroll as StaffPayrollRow[],
    ...(employeePayments === undefined ? {} : { employeePayments }),
    driverPayroll: driverPayroll as DriverPayrollRow[],
    warnings: warnings as string[],
    approvedClosings: approvedClosings as MonthlyAccountingSnapshot["approvedClosings"],
    expenses: { ...row.expenses, byCategory: snapshotObject(row.expenses.byCategory) ? row.expenses.byCategory : {},
      ...(accountingExpenseInputs === undefined ? {} : { accountingExpenseInputs }) },
  };
}

const validIntroducerFeeTypes = new Set<IntroducerFeeType>([
  "none",
  "sales10",
  "netSales10",
  "gross10",
  "higherSalesGross10",
  "higherNetSalesGross10",
]);

/** Firebaseのパス値を月次紹介者制御イベントとして安全に復元する。 */
export function normalizeIntroducerMonthEvent(
  value: unknown,
  month: string,
  castId: string,
): IntroducerMonthEvent | undefined {
  if (!snapshotObject(value) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !castId) return undefined;
  const row = value as Record<string, unknown>;
  if (row.id !== castId || row.castId !== castId || row.month !== month
    || (row.state !== "deleted" && row.state !== "reassigned")
    || !snapshotString(row.castName)
    || !snapshotString(row.deletedIntroducerId)
    || !snapshotString(row.deletedIntroducerName)
    || !snapshotIsoInstant(row.deletedAt)
    || !snapshotString(row.deletedBy)
    || !snapshotInteger(row.revision) || Number(row.revision) < 1
    || !snapshotIsoInstant(row.createdAt)
    || !snapshotString(row.createdBy)
    || !snapshotIsoInstant(row.updatedAt)
    || !snapshotString(row.updatedBy)) return undefined;
  const updatedAtMsInstant = row.updatedAtMs === undefined ? undefined : snapshotMillisecondsInstant(row.updatedAtMs);
  // updatedAtMsは実Firebase保存順専用。長い通信遅延で月を跨いでも、原子的に
  // 保存済みのeventを破損扱いにしない。適用月は操作開始時のupdatedAtで固定する。
  if ((row.updatedAtMs !== undefined && !updatedAtMsInstant)
    || japanMonthFromTimestamp(row.updatedAt) !== month) return undefined;
  if (row.createdAt > row.updatedAt || row.deletedAt > row.updatedAt) return undefined;
  if (row.sourceCastId !== undefined && !snapshotString(row.sourceCastId)) return undefined;
  if (row.state === "deleted") {
    if (row.introducer !== undefined || row.reassignedAt !== undefined
      || row.reassignedAtMs !== undefined || row.reassignedBy !== undefined) return undefined;
  } else {
    if (!snapshotIsoInstant(row.reassignedAt) || !snapshotString(row.reassignedBy) || !snapshotObject(row.introducer)
      || row.deletedAt > row.reassignedAt || row.reassignedAt > row.updatedAt) return undefined;
    const reassignedAtMsInstant = row.reassignedAtMs === undefined ? undefined : snapshotMillisecondsInstant(row.reassignedAtMs);
    if ((row.reassignedAtMs !== undefined && !reassignedAtMsInstant)
      || japanMonthFromTimestamp(row.reassignedAt) !== month) return undefined;
    const introducer = row.introducer as Record<string, unknown>;
    if (!snapshotString(introducer.id) || !snapshotString(introducer.name)
      || !validIntroducerFeeTypes.has(introducer.feeType as IntroducerFeeType)
      || typeof introducer.attendanceAdvisoryEnabled !== "boolean"
      || typeof introducer.entryAdvisoryEnabled !== "boolean"
      || !snapshotNonNegative(introducer.attendanceAdvisoryFee)
      || !snapshotNonNegative(introducer.entryAdvisoryFee)) return undefined;
  }
  return row as IntroducerMonthEvent;
}

export function normalizeIntroducerDeletionCommit(
  value: unknown,
  introducerId: string,
): IntroducerDeletionCommit | undefined {
  if (!snapshotObject(value) || !introducerId) return undefined;
  const row = value as Record<string, unknown>;
  if (row.id !== introducerId || row.introducerId !== introducerId
    || !snapshotString(row.introducerName)
    || typeof row.month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(row.month)
    || !snapshotString(row.token) || !snapshotString(row.owner)
    || !snapshotInteger(row.deletedAtMs)
    || !snapshotIsoInstant(row.completedAt)
    || !snapshotInteger(row.completedAtMs)) return undefined;
  const deletedAtMsInstant = snapshotMillisecondsInstant(row.deletedAtMs);
  const completedAtMsInstant = snapshotMillisecondsInstant(row.completedAtMs);
  if (!deletedAtMsInstant || !completedAtMsInstant
    || Date.parse(row.completedAt) !== row.deletedAtMs
    || Number(row.completedAtMs) < Number(row.deletedAtMs)
    || japanMonthFromTimestamp(deletedAtMsInstant) !== row.month) return undefined;
  const linked = row.linkedCastIds;
  if (linked !== undefined && (!snapshotObject(linked)
    || Object.values(linked).some((selected) => selected !== true))) return undefined;
  return {
    id: introducerId,
    introducerId,
    introducerName: row.introducerName,
    month: row.month,
    token: row.token,
    owner: row.owner,
    deletedAtMs: row.deletedAtMs,
    completedAt: row.completedAt,
    completedAtMs: row.completedAtMs,
    linkedCastIds: linked ? Object.keys(linked).sort() : [],
  } as IntroducerDeletionCommit;
}

function employeeIdsForAccounting(staff: StaffRecord[], closings: DailyClosing[]) {
  const ids = new Set(staff.filter((member) => member.employmentType === "employee").map((member) => member.id));
  for (const closing of closings) {
    try { normalizeDailyEmployeePayments(closing.employeePayments).forEach((row) => ids.add(row.staffId)); }
    catch { /* 不正明細は社員支払の集計・確定検証で警告する。 */ }
  }
  return ids;
}

export function calculateStaffPayroll(
  closings: DailyClosing[],
  adjustments: MonthlyAdjustments,
  staff: StaffRecord[] = [],
  month = "",
): StaffPayrollRow[] {
  const map = new Map<string, StaffPayrollRow>();
  const hourlyEntries = new Map<string, StaffHourlySource[]>();
  const staffById = new Map(staff.map((member) => [member.id, member]));
  const employeeIds = employeeIdsForAccounting(staff, closings);
  const monthWorkIds = new Set(closings.flatMap((closing) => (closing.staffWork ?? [])
    .filter((work) => work.kind === "regular")
    .map((work) => work.staffId)));
  closings.forEach((closing) => (closing.staffWork ?? []).forEach((work) => {
    if (employeeIds.has(work.staffId)) return;
    const converted = work.kind === "trial"
      ? staff.find((member) => member.convertedFromTrialId === work.staffId && member.hiredAt?.startsWith(month))
      : undefined;
    const source = work.kind === "trial" ? staffById.get(work.staffId) : undefined;
    // 旧版の物理削除で在籍側だけ消えた場合も、体入側に残る変換先IDが
    // 同月regular勤務に実在するときだけ同一人物として給与を統合する。
    const missingConvertedTargetId = source?.convertedToStaffId
      && monthWorkIds.has(source.convertedToStaffId)
      ? source.convertedToStaffId
      : undefined;
    const staffId = converted?.id || missingConvertedTargetId || work.staffId;
    const row = map.get(staffId) || {
      id: staffId,
      name: converted?.name || work.name,
      hours: 0,
      hourly: 0,
      sales: 0,
      bottle: 0,
      gross: 0,
      daily: 0,
      net: 0,
    };
    row.hours += work.hours;
    const entries = hourlyEntries.get(staffId) || [];
    const master = staffById.get(work.staffId);
    const hourlyRate = work.kind === "regular" && month >= STAFF_MONTHLY_RATES_START_MONTH && master
      ? staffMonthlyRateForMonth(master, month) : work.hourlyRate;
    entries.push({ businessDate: closing.businessDate, staffId: work.staffId, kind: work.kind,
      hours: work.hours, hourlyRate });
    hourlyEntries.set(staffId, entries);
    row.daily += work.dailyPayment;
    map.set(staffId, row);
  }));
  return [...map.values()].map((row) => {
    const hourlySources = [...(hourlyEntries.get(row.id) || [])].sort((left, right) =>
      left.businessDate.localeCompare(right.businessDate) || left.staffId.localeCompare(right.staffId));
    const hourlyByDay = calculateDailyHourlyPay(hourlySources);
    const hourly = hourlyByDay.reduce((sum, day) => sum + day.amount, 0);
    // 勤務の統合後に一人につき一度だけ、同月に入店した本人の体入時の月額手当を参照する。
    const trialId = hourlySources.find((source) => source.kind === "trial" && source.staffId !== row.id)?.staffId;
    // 在籍側に保存した訂正は0円を含めて優先し、未入力の項目だけ引き継ぐ。
    const allowance = (amounts: Record<string, number>) => amounts[row.id] ?? (trialId ? amounts[trialId] : undefined) ?? 0;
    const sales = allowance(adjustments.staffSalesAllowance);
    const bottle = allowance(adjustments.staffBottleAllowance);
    const gross = hourly + sales + bottle;
    return { ...row, hourly, hourlyByDay, hourlySources, sales, bottle, gross, net: gross - row.daily };
  });
}

function paymentBasis(reward: CastReward | undefined, feeType: string) {
  if (reward && feeType === "none") {
    return { salesBase: 0, salesFee: 0, grossBase: 0, grossFee: 0, adopted: "紹介料発生なし", fee: 0 };
  }
  if (!reward || !validIntroducerFeeTypes.has(feeType as IntroducerFeeType)) {
    return { salesBase: 0, salesFee: 0, grossBase: reward?.grossPay || 0, grossFee: 0, adopted: reward ? "報酬形態未設定" : "入店顧問料のみ", fee: 0 };
  }
  const typedFee = feeType as IntroducerFeeType;
  const salesBase = introducerSalesBase(reward, typedFee);
  const salesFee = Math.floor(salesBase / 10);
  const grossBase = reward.grossPay;
  const grossFee = Math.floor(grossBase / 10);
  const salesLabel = typedFee === "netSales10" || typedFee === "higherNetSalesGross10"
    ? "酒代原価引き売上10%"
    : "売上10%";
  if (typedFee === "gross10") return { salesBase, salesFee, grossBase, grossFee, adopted: "総支給額10%", fee: grossFee };
  if (typedFee === "higherSalesGross10" || typedFee === "higherNetSalesGross10") {
    const grossWins = grossFee > salesFee;
    return { salesBase, salesFee, grossBase, grossFee, adopted: grossWins ? "総支給額10%" : salesLabel, fee: Math.max(salesFee, grossFee) };
  }
  return { salesBase, salesFee, grossBase, grossFee, adopted: salesLabel, fee: salesFee };
}

function fallbackEntryEvents(data: WorkspaceData, month: string): IntroducerEntryEvent[] {
  return data.casts.flatMap((cast): IntroducerEntryEvent[] => {
    if (!cast.hiredAt?.startsWith(month) || !cast.introducerId || !(cast.entryAdvisoryFee && cast.entryAdvisoryFee > 0)) return [];
    const introducer = data.introducers.find((row) => row.id === cast.introducerId);
    if (!introducer) return [];
    return [{
      id: `fallback_${cast.id}`,
      month,
      hiredAt: cast.hiredAt,
      castId: cast.id,
      castName: cast.name,
      introducerId: introducer.id,
      introducerName: introducer.name,
      feeType: introducer.feeType,
      amount: cast.entryAdvisoryFee,
      createdAt: cast.createdAt,
      createdBy: "legacy-master",
      updatedAt: cast.updatedAt,
      updatedBy: "legacy-master",
    }];
  });
}

function withArchivedMasters(data: WorkspaceData & { archivedCasts?: CastRecord[]; archivedStaff?: StaffRecord[] }): WorkspaceData {
  const byId = new Map<string, CastRecord>();
  (data.archivedCasts || []).forEach((cast) => byId.set(cast.id, cast));
  data.casts.forEach((cast) => byId.set(cast.id, cast));
  const staffById = new Map<string, StaffRecord>();
  (data.archivedStaff || []).forEach((member) => staffById.set(member.id, member));
  data.staff.forEach((member) => staffById.set(member.id, member));
  return { ...data, casts: [...byId.values()], staff: [...staffById.values()] };
}

export function introducerEntryEventConflicts(
  rewards: CastReward[],
  data: WorkspaceData,
  month: string,
  storedEvents: IntroducerEntryEvent[] = [],
  introducerMonthEvents: IntroducerMonthEvent[] = [],
  introducerDeletionCommits: IntroducerDeletionCommit[] = [],
) {
  const castById = new Map(data.casts.map((cast) => [cast.id, cast]));
  return rewards.flatMap((reward): string[] => {
    const cast = castById.get(reward.id);
    if (!cast?.convertedFromTrialId || cast.entryInstallments || reward.advisoryDays !== 0 || !cast.hiredAt?.startsWith(month)) return [];
    if (castIntroducerOverrideForAccounting(cast.id, castById, month, introducerDeletionCommits) !== undefined) return [];
    const entry = storedEvents.find((event) => event.month === month && event.castId === cast.id);
    if (!entry || entry.amount === 0 || reward.introducer?.id === entry.introducerId) return [];
    const aliases = new Set([cast.id, cast.convertedFromTrialId]);
    const event = introducerMonthEvents.filter((candidate) => candidate.month === month && aliases.has(candidate.castId))
      .sort(compareIntroducerMonthEventEffectiveOrder)
      .at(-1);
    const commit = deletionCommitForAliases(aliases, month, introducerDeletionCommits);
    const latestSpecial = [
      ...(event ? [{ state: event.state, order: introducerMonthEventEffectiveOrderValue(event) }] : []),
      ...(commit ? [{ state: "deleted" as const, order: commit.completedAtMs }] : []),
    ].sort((left, right) => left.order - right.order).at(-1);
    // 削除が最後の明示操作なら当月0円が確定仕様なので、紹介者差は曖昧さにならない。
    if (latestSpecial?.state === "deleted") return [];
    const dailyIntroducer = reward.introducer?.name || "紹介者なし";
    return [`${reward.name}は体入日の紹介者（${dailyIntroducer}）と入店時の紹介者（${entry.introducerName}）が異なるため、入店顧問料を確定できません。適用する紹介者を確認してください。`];
  });
}

function monthEventForCast(
  castId: string,
  data: WorkspaceData,
  month: string,
  events: IntroducerMonthEvent[],
) {
  const cast = data.casts.find((row) => row.id === castId);
  const aliases = new Set([
    castId,
    cast?.convertedFromTrialId,
    ...data.casts.filter((row) => row.convertedToCastId === castId).map((row) => row.id),
  ].filter((value): value is string => Boolean(value)));
  const candidates = events.filter((event) => event.month === month && aliases.has(event.castId));
  return [...candidates].sort(compareIntroducerMonthEventEffectiveOrder).at(-1);
}

function deletionCommitForAliases(
  aliases: Set<string>,
  month: string,
  commits: IntroducerDeletionCommit[],
) {
  return commits.filter((commit) => commit.month === month
    && commit.linkedCastIds.some((linkedId) => aliases.has(linkedId)))
    .sort((left, right) => left.completedAtMs - right.completedAtMs || left.id.localeCompare(right.id))
    .at(-1);
}

/** 不正な分割記録からの推測・一括への振替はせず、該当月は警告して確定を止める。 */
function installmentIssue(cast: CastRecord, month: string) {
  const plan = cast.entryInstallments;
  if (!plan || cast.entryCancelledAt) return;
  const hireMonth = cast.hiredAt?.slice(0, 7) ?? "";
  if (!plan.months?.[month] && !(Array.isArray(plan.order) && plan.order.includes(month)) && hireMonth !== month) return;
  try {
    assertEntryInstallments(plan, hireMonth);
  } catch (error) {
    return `${cast.name}（${month}月度）の${error instanceof Error ? error.message : "分割入店顧問料を確認してください。"}`;
  }
}

export function calculateIntroducerPayments(
  rewards: CastReward[],
  data: WorkspaceData,
  month: string,
  storedEvents: IntroducerEntryEvent[] = [],
  introducerMonthEvents: IntroducerMonthEvent[] = [],
  introducerDeletionCommits: IntroducerDeletionCommit[] = [],
  issues?: string[],
): IntroducerPaymentRow[] {
  const entries = new Map<string, IntroducerEntryEvent>();
  fallbackEntryEvents(data, month).forEach((event) => entries.set(event.castId, event));
  const castById = new Map(data.casts.map((cast) => [cast.id, cast]));
  storedEvents.filter((event) => event.month === month).forEach((event) => {
    const cast = castById.get(event.castId);
    // 現在または論理削除済みのキャストマスタが残っている場合は、その値を正とする。
    // マスタ更新後にイベント側の同期だけ失敗しても、古い顧問料を過払いしない。
    const castUpdatedInTargetMonth = Boolean(cast && Number.isFinite(Date.parse(cast.updatedAt))
      && japanMonthFromTimestamp(cast.updatedAt) === month);
    if (cast && castUpdatedInTargetMonth) {
      const sameCurrentTerms = cast.hiredAt === event.hiredAt
        && cast.hiredAt?.startsWith(month)
        && cast.introducerId === event.introducerId
        && Number(cast.entryAdvisoryFee || 0) === event.amount;
      if (!sameCurrentTerms || event.amount < 0) return;
    }
    // 保存イベントを当時スナップショットとして優先し、後日の名称・報酬形態変更や削除で書き換えない。
    entries.set(event.castId, event);
  });
  const rewardByCast = new Map(rewards.map((reward) => [reward.id, reward]));
  const castIds = new Set([
    ...rewardByCast.keys(),
    ...entries.keys(),
    ...introducerMonthEvents.filter((event) => event.month === month && event.state === "reassigned").map((event) => event.castId),
    ...data.casts.filter((cast) => cast.hiredAt?.startsWith(`${month}-`)
      && castIntroducerOverrideForAccounting(cast.id, castById, month, introducerDeletionCommits))
      .map((cast) => cast.id),
  ]);
  const payments = [...castIds].flatMap((castId): IntroducerPaymentRow[] => {
    const reward = rewardByCast.get(castId);
    const entry = entries.get(castId);
    const monthEvent = monthEventForCast(castId, data, month, introducerMonthEvents);
    const cast = castById.get(castId);
    const aliases = new Set([
      castId,
      cast?.convertedFromTrialId,
      ...data.casts.filter((row) => row.convertedToCastId === castId).map((row) => row.id),
    ].filter((value): value is string => Boolean(value)));
    const deletionCommit = [
      ...introducerDeletionCommits.filter((commit) => commit.month === month
        && commit.linkedCastIds.some((linkedId) => aliases.has(linkedId))),
      ...introducerDeletionCommits.filter((commit) => commit.month === month
        && cast !== undefined && !cast.deletedAt && cast.introducerId === commit.introducerId),
    ].filter((commit, index, rows) => rows.findIndex((candidate) => candidate.id === commit.id) === index)
      .sort((left, right) => left.completedAtMs - right.completedAtMs || left.id.localeCompare(right.id))
      .at(-1);
    const latestSpecial = [
      ...(monthEvent ? [{ kind: "event" as const, order: introducerMonthEventEffectiveOrderValue(monthEvent), event: monthEvent }] : []),
      ...(deletionCommit ? [{ kind: "commit" as const, order: deletionCommit.completedAtMs }] : []),
    ].sort((left, right) => left.order - right.order || (left.kind === "commit" ? 1 : -1)).at(-1);
    const monthlyIntroducer = castIntroducerOverrideForAccounting(castId, castById, month, introducerDeletionCommits);
    if (monthlyIntroducer === false) return [];
    if (monthlyIntroducer === undefined && (latestSpecial?.kind === "commit" || latestSpecial?.event.state === "deleted")) return [];
    const effectiveMonthEvent = latestSpecial?.kind === "event" ? latestSpecial.event : undefined;
    const intro = reward
      ? reward.introducer
      : monthlyIntroducer ?? (effectiveMonthEvent?.state === "reassigned"
        ? effectiveMonthEvent.introducer
        : undefined);
    // 出勤済みで最後の日次が「紹介者なし」なら、入店時イベントだけを旧紹介者へ支払わない。
    if (reward && !intro) return [];
    if (!intro && !entry) return [];
    const feeType = typeof intro?.feeType === "string" ? intro.feeType : entry?.feeType || "";
    const basis = paymentBasis(reward, feeType);
    const attendanceEnabled = intro
      ? intro.attendanceAdvisoryEnabled !== false
      : false;
    const attendanceAdvisory = attendanceEnabled
      ? (reward?.advisoryDays || 0) * (intro?.attendanceAdvisoryFee || 0)
      : 0;
    // 旧版の物理削除でキャストマスタが残っていなくても、保存済み入店イベントの
    // 採用日を使って当時発生した一回分を維持する。
    const hiredThisMonth = Boolean(cast?.hiredAt?.startsWith(month) || entry?.hiredAt?.startsWith(month));
    // 体入後に同月在籍化し、在籍後は一度も出勤していない場合、最後の日次は
    // 体入日のため入店顧問料が0のままになる。入店時に保存したイベントと紹介者が
    // 同一なら、その一回分だけは採用日基準で計上する（異なる紹介者は推測しない）。
    const sameIntroducerEntryWithoutRegularAttendance = Boolean(
      monthlyIntroducer === undefined
        && reward
        && reward.advisoryDays === 0
        && cast?.convertedFromTrialId
        && intro
        && entry
        && entry.introducerId === intro.id
        && entry.amount > 0,
    );
    // 日次がある人物は、入店顧問料も含めて最後に保存された日次（または再設定イベント）の
    // snapshotを月全体へ適用する。保存イベントは月内に日次が一度もない入店キャスト専用。
    // 明示した0円訂正は同じ紹介者の入店顧問料だけへ適用し、歩合・出勤顧問料は維持する。
    const cancelledEntryFee = monthlyIntroducer === undefined && entry?.amount === 0 && entry.introducerId === intro?.id;
    const entryAdvisory = cast?.entryInstallments || cancelledEntryFee ? 0 : intro
      ? (hiredThisMonth && sameIntroducerEntryWithoutRegularAttendance
        ? entry!.amount
        : hiredThisMonth && intro.entryAdvisoryEnabled !== false ? intro.entryAdvisoryFee || 0 : 0)
      : entry?.amount || 0;
    if (!reward && entryAdvisory <= 0) return [];
    const advisory = attendanceAdvisory + entryAdvisory;
    const introducerId = intro?.id || entry!.introducerId;
    return [{
      id: `${introducerId}_${castId}`,
      introducerId,
      castId,
      introducer: intro?.name || entry!.introducerName,
      cast: reward?.name || entry?.castName || cast?.name || effectiveMonthEvent?.castName || "名称未設定",
      feeType,
      honShimeiLiquorCost: reward?.honShimeiLiquorCost || 0,
      salesBase: basis.salesBase,
      salesFee: basis.salesFee,
      grossBase: basis.grossBase,
      grossFee: basis.grossFee,
      adopted: basis.adopted,
      attendanceAdvisoryEnabled: Boolean(intro?.attendanceAdvisoryEnabled || attendanceAdvisory),
      entryAdvisoryEnabled: !cast?.entryInstallments && Boolean(entryAdvisory || (hiredThisMonth && intro?.entryAdvisoryEnabled)),
      attendanceAdvisory,
      entryAdvisory,
      advisory,
      total: basis.fee + advisory,
    }];
  });
  // 分割は勤務・日次スナップショットに依存しない。歩合と支払先が違う月は顧問料だけを別行へ載せる。
  const byPayment = new Map(payments.map(row => [row.id, row]));
  const payees = new Map(data.introducers.map(row => [row.id, row]));
  for (const cast of castById.values()) {
    const plan = cast.entryInstallments;
    if (!plan || cast.entryCancelledAt) continue;
    const issue = installmentIssue(cast, month);
    if (issue) {
      if (!issues) throw new Error(issue);
      issues.push(issue);
      continue;
    }
    const slot = plan.months?.[month];
    if (!slot || slot.cancelled) continue;
    // 削除された支払先の未確定分は失効。確定分は保存済みスナップショットを使用する。
    const payee = payees.get(slot.introducerId);
    if (!payee) continue;
    const id = `${slot.introducerId}_${cast.id}`;
    const payment: IntroducerPaymentRow = byPayment.get(id) ?? {
      id, introducerId: slot.introducerId, introducer: payee.name, castId: cast.id, cast: cast.name,
      feeType: slot.feeType, adopted: "入店顧問料のみ", honShimeiLiquorCost: 0,
      salesBase: 0, salesFee: 0, grossBase: 0, grossFee: 0,
      attendanceAdvisoryEnabled: false, attendanceAdvisory: 0, entryAdvisory: 0, advisory: 0, total: 0,
    };
    const index = plan.order.indexOf(month) + 1;
    const remaining = plan.order.slice(index).reduce((sum, key) => {
      const next = plan.months[key];
      return next.cancelled || !payees.has(next.introducerId) ? sum : sum + next.amount;
    }, 0);
    payment.entryAdvisoryEnabled = true;
    payment.entryInstallment = { total: plan.total, remaining, index, count: plan.order.length };
    payment.entryAdvisory = slot.amount;
    payment.advisory = payment.attendanceAdvisory + slot.amount;
    payment.total += slot.amount;
    if (!byPayment.has(id)) payments.push(payment);
  }
  return payments.sort((left, right) => left.introducer.localeCompare(right.introducer, "ja") || left.cast.localeCompare(right.cast, "ja"));
}

function staffPayrollInputWarnings(rows: DailyClosing[], staff: StaffRecord[], month: string) {
  const masters = new Map(staff.map((member) => [member.id, member]));
  const employeeIds = employeeIdsForAccounting(staff, rows);
  return rows.flatMap((closing) => (closing.staffWork ?? []).flatMap((work) => {
    const warnings: string[] = [];
    const label = `${closing.businessDate}・${work.name}（スタッフID: ${work.staffId}）`;
    if (employeeIds.has(work.staffId)) return [`${label}は社員のためアルバイト勤務・時給給与へ登録できません。社員日払いで登録してください。`];
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(work.startTime)
      || !/^([01]\d|2[0-3]):[0-5]\d$/.test(work.endTime)
      || !Number.isSafeInteger(work.hours * 4) || work.hours < 0
      || hoursBetweenQuarter(work.startTime, work.endTime) !== work.hours) {
      warnings.push(`${label}の勤務時間が出退勤時刻と一致しません。日次勤務を確認してください。`);
    }
    const master = masters.get(work.staffId);
    const rate = work.kind === "regular" && month >= STAFF_MONTHLY_RATES_START_MONTH && master
      ? staffMonthlyRateForMonth(master, month) : work.hourlyRate;
    if (!Number.isSafeInteger(rate) || rate <= 0) {
      warnings.push(`${label}の適用時給が未設定または不正です。1円以上の整数で設定してください。`);
    }
    return warnings;
  }));
}

export function monthlyAccountingWarnings(rows: DailyClosing[], casts: CastRecord[] = [], month = "", staff: StaffRecord[] = []) {
  const yen = new Intl.NumberFormat("ja-JP", { style: "currency", currency: "JPY", maximumFractionDigits: 0 });
  const warnings: string[] = [];
  rows.forEach((closing) => {
    (closing.integrityIssues ?? []).forEach((issue) => warnings.push(`${closing.businessDate || closing.id}: ${issue}`));
    if (closing.cash.difference !== 0) warnings.push(`${closing.businessDate}の現金照合に${yen.format(closing.cash.difference)}の差額があります。`);
    (closing.casts ?? []).filter((row) => row.kind === "regular" && row.hourlyRate <= 0)
      .forEach((row) => warnings.push(`${closing.businessDate}・${row.name}の時給が未設定です。`));
  });
  // 紹介者条件の月途中変更は、最後に保存された日次条件へ統一して算出する。
  void casts;
  return [...new Set([...warnings, ...staffPayrollInputWarnings(rows, staff, month)])];
}

function effectiveIntroducerIssues(rewards: CastReward[]) {
  return rewards
    .filter((reward) => reward.introducer && !validIntroducerFeeTypes.has(String(reward.introducer.feeType || "") as IntroducerFeeType))
    .map((reward) => `${reward.name}の当月適用対象となる紹介者報酬形態が未設定です。`);
}

function introducerConditionKey(value: DailyClosing["casts"][number]["introducer"] | undefined) {
  return JSON.stringify(canonicalize(value || null));
}

/**
 * 保存順が復元できない旧日次、またはFirebaseサーバー時刻が同一の競合を検出する。
 * 表示計算は決定的に継続するが、条件を推測した月次確定は許可しない。
 */
function introducerSaveOrderIssues(
  data: WorkspaceData,
  month: string,
  events: IntroducerMonthEvent[],
  commits: IntroducerDeletionCommit[],
) {
  const approved = data.closings.filter((closing) => closing.status === "approved"
    && closing.businessDate.startsWith(month));
  const castById = new Map(data.casts.map((cast) => [cast.id, cast]));
  const groups = new Map<string, Array<{ closing: DailyClosing; row: DailyClosing["casts"][number] }>>();
  const monthDailyMasterIds = new Set(approved.flatMap((closing) => (closing.casts || [])
    .filter((row) => row.kind === "regular")
    .map((row) => row.masterId)));
  // 出勤がなくても入店顧問料は発生し得るため、イベントだけを持つ人物も検査する。
  data.casts.forEach((cast) => {
    const id = castMasterIdentityForMonth(cast.id, castById, data.casts, month, monthDailyMasterIds);
    if (!groups.has(id)) groups.set(id, []);
  });
  events.filter((event) => event.month === month).forEach((event) => {
    const id = castMasterIdentityForMonth(event.castId, castById, data.casts, month, monthDailyMasterIds);
    if (!groups.has(id)) groups.set(id, []);
  });
  commits.filter((commit) => commit.month === month).forEach((commit) => {
    commit.linkedCastIds.forEach((linkedId) => {
      const id = castMasterIdentityForMonth(linkedId, castById, data.casts, month, monthDailyMasterIds);
      if (!groups.has(id)) groups.set(id, []);
    });
  });
  approved.forEach((closing) => (closing.casts || []).forEach((row) => {
    if (row.kind === "dispatch") return;
    const id = castIdentityForMonth(row, castById, data.casts, month, monthDailyMasterIds);
    groups.set(id, [...(groups.get(id) || []), { closing, row }]);
  }));

  return [...groups.entries()].flatMap(([castId, entries]): string[] => {
    const trialIds = [...new Set(entries.filter(({ row }) => row.kind === "trial").map(({ row }) => row.masterId))];
    if (castIntroducerOverrideForAccounting(castId, castById, month, commits, trialIds) !== undefined) return [];
    const name = castById.get(castId)?.name || entries[0]?.row.name
      || events.find((event) => event.month === month && event.castId === castId)?.castName
      || castId;
    const distinctDailyTerms = new Set(entries.map(({ row }) => introducerConditionKey(row.introducer)));
    const issues: string[] = [];
    if (distinctDailyTerms.size > 1 && entries.some(({ closing }) => !hasDailyClosingSubmissionOrder(closing))) {
      issues.push(`${name}の旧日次に店舗保存順がないため、当月の紹介者条件を確定できません。該当日次を差し戻して再送してください。`);
    }
    const dailyByOrder = new Map<number, Set<string>>();
    entries.filter(({ closing }) => hasDailyClosingSubmissionOrder(closing)).forEach(({ closing, row }) => {
      const order = dailyClosingSubmissionOrderValue(closing);
      dailyByOrder.set(order, new Set([...(dailyByOrder.get(order) || []), introducerConditionKey(row.introducer)]));
    });
    if ([...dailyByOrder.values()].some((terms) => terms.size > 1)) {
      issues.push(`${name}の紹介者条件が同じ店舗保存時刻で競合しています。該当日次を差し戻して再送してください。`);
    }

    const cast = castById.get(castId);
    const aliases = new Set([
      castId,
      cast?.convertedFromTrialId,
      ...data.casts.filter((candidate) => candidate.convertedToCastId === castId).map((candidate) => candidate.id),
      ...entries.map(({ row }) => row.masterId),
    ].filter((value): value is string => Boolean(value)));
    const candidateEvents = events.filter((event) => event.month === month && aliases.has(event.castId));
    const candidateCommits = commits.filter((commit) => commit.month === month
      && commit.linkedCastIds.some((linkedId) => aliases.has(linkedId)));
    const eventResolution = (event: IntroducerMonthEvent) => JSON.stringify(canonicalize({
      state: event.state,
      terms: event.state === "deleted" ? undefined : event.introducer,
      // deletedは月全体0で保存順に影響しない。reassignedは日次との前後判定に
      // 再設定時刻を使うため、条件が同じでもこの値の差を曖昧なままにしない。
      effectiveOrder: event.state === "reassigned"
        ? introducerMonthEventEffectiveOrderValue(event)
        : undefined,
    }));
    const distinctEventResolutions = new Set(candidateEvents.map(eventResolution));
    if (distinctEventResolutions.size > 1
      && candidateEvents.some((event) => !Number.isSafeInteger(event.updatedAtMs))) {
      issues.push(`${name}の旧紹介者変更履歴にサーバー保存順がないため、当月の条件を確定できません。キャストデータを保存し直してください。`);
    }
    const eventByServerOrder = new Map<number, Set<string>>();
    candidateEvents.filter((event) => Number.isSafeInteger(event.updatedAtMs) && Number(event.updatedAtMs) >= 0)
      .forEach((event) => {
        const resolution = eventResolution(event);
        eventByServerOrder.set(event.updatedAtMs!, new Set([...(eventByServerOrder.get(event.updatedAtMs!) || []), resolution]));
      });
    if ([...eventByServerOrder.values()].some((terms) => terms.size > 1)) {
      issues.push(`${name}の紹介者変更履歴が同じサーバー保存時刻で競合しています。キャストデータを保存し直してください。`);
    }

    const specialByServerOrder = new Map<number, Set<string>>();
    candidateEvents.forEach((event) => {
      const order = event.state === "reassigned" ? event.reassignedAtMs : event.updatedAtMs;
      if (!Number.isSafeInteger(order)) return;
      const resolution = introducerConditionKey(event.state === "reassigned" ? event.introducer : undefined);
      specialByServerOrder.set(order!, new Set([...(specialByServerOrder.get(order!) || []), resolution]));
    });
    candidateCommits.forEach((commit) => {
      const resolution = introducerConditionKey(undefined);
      specialByServerOrder.set(commit.completedAtMs, new Set([...(specialByServerOrder.get(commit.completedAtMs) || []), resolution]));
    });
    if ([...specialByServerOrder.values()].some((terms) => terms.size > 1)) {
      issues.push(`${name}の紹介者削除・再設定が同じサーバー時刻で競合しています。キャストデータを保存し直してください。`);
    }

    const latestDaily = [...entries].sort((left, right) =>
      compareDailyClosingSubmissionOrder(left.closing, right.closing)
      || left.closing.businessDate.localeCompare(right.closing.businessDate)
      || left.closing.id.localeCompare(right.closing.id)
      || left.row.posCastId.localeCompare(right.row.posCastId)).at(-1);
    const latestEvent = [...candidateEvents].sort(compareIntroducerMonthEventEffectiveOrder).at(-1);
    const latestCommit = deletionCommitForAliases(aliases, month, candidateCommits);
    const latestSpecial = [
      ...(latestEvent ? [{ kind: "event" as const, order: introducerMonthEventEffectiveOrderValue(latestEvent), event: latestEvent }] : []),
      ...(latestCommit ? [{ kind: "commit" as const, order: latestCommit.completedAtMs }] : []),
    ].sort((left, right) => left.order - right.order || (left.kind === "commit" ? 1 : -1)).at(-1);
    if (latestEvent?.state === "reassigned") {
      const eventTerms = introducerConditionKey(latestEvent.introducer);
      if (entries.some(({ closing, row }) =>
        !hasDailyClosingSubmissionOrder(closing) && introducerConditionKey(row.introducer) !== eventTerms)) {
        issues.push(`${name}の旧日次と紹介者再設定の前後関係を復元できません。該当日次を差し戻して再送してください。`);
      }
      if (latestDaily
        && Number.isSafeInteger(latestDaily.closing.submittedAtMs)
        && !Number.isSafeInteger(latestEvent.reassignedAtMs)
        && introducerConditionKey(latestDaily.row.introducer) !== eventTerms) {
        issues.push(`${name}の日次保存と旧紹介者再設定の前後関係を復元できません。キャストデータまたは日次を保存し直してください。`);
      }
    }
    const eventEffectiveServerOrder = latestEvent?.state === "reassigned"
      ? latestEvent.reassignedAtMs
      : latestEvent?.updatedAtMs;
    if (latestDaily && latestEvent
      && Number.isSafeInteger(latestDaily.closing.submittedAtMs)
      && Number.isSafeInteger(eventEffectiveServerOrder)
      && latestDaily.closing.submittedAtMs === eventEffectiveServerOrder) {
      const dailyTerms = introducerConditionKey(latestDaily.row.introducer);
      const eventTerms = latestEvent.state === "deleted"
        ? introducerConditionKey(undefined)
        : introducerConditionKey(latestEvent.introducer);
      if (dailyTerms !== eventTerms) {
        issues.push(`${name}の日次保存と紹介者変更が同じサーバー時刻で競合しています。キャストデータまたは日次を保存し直してください。`);
      }
    }
    if (latestDaily && latestSpecial
      && Number.isSafeInteger(latestDaily.closing.submittedAtMs)
      && Number.isSafeInteger(latestSpecial.order)
      && latestDaily.closing.submittedAtMs === latestSpecial.order) {
      const dailyTerms = introducerConditionKey(latestDaily.row.introducer);
      const specialTerms = latestSpecial.kind === "event" && latestSpecial.event.state === "reassigned"
        ? introducerConditionKey(latestSpecial.event.introducer)
        : introducerConditionKey(undefined);
      if (dailyTerms !== specialTerms) {
        issues.push(`${name}の日次保存と紹介者削除・再設定が同じサーバー時刻で競合しています。キャストデータまたは日次を保存し直してください。`);
      }
    }
    return [...new Set(issues)];
  });
}

/**
 * キャスト保存と月次イベント同期の間に通信断・月次確定ロックが入った場合も、
 * 不整合な状態のまま確定スナップショットを作らないための検査。
 */
function introducerMonthEventConsistencyIssues(
  data: WorkspaceData,
  month: string,
  events: IntroducerMonthEvent[],
  commits: IntroducerDeletionCommit[],
) {
  const currentCasts = data.casts.filter((cast) => !(cast as CastRecord & { deletedAt?: string }).deletedAt);
  const castById = new Map(currentCasts.map((cast) => [cast.id, cast]));
  const canonicalCasts = new Map<string, CastRecord>();
  currentCasts.forEach((cast) => {
    const converted = cast.convertedToCastId ? castById.get(cast.convertedToCastId) : undefined;
    const canonical = converted || cast;
    canonicalCasts.set(canonical.id, canonical);
  });
  const scopedData = { ...data, casts: currentCasts };
  return [...canonicalCasts.values()].flatMap((cast): string[] => {
    if (castIntroducerOverrideForAccounting(cast.id, castById, month, commits) !== undefined) return [];
    const event = monthEventForCast(cast.id, scopedData, month, events);
    if (!event) return [];
    const aliasIds = new Set([
      cast.id,
      cast.convertedFromTrialId,
      ...currentCasts.filter((candidate) => candidate.convertedToCastId === cast.id).map((candidate) => candidate.id),
    ].filter((value): value is string => Boolean(value)));
    const deletionCommit = deletionCommitForAliases(aliasIds, month, commits);
    if (deletionCommit && deletionCommit.completedAtMs >= introducerMonthEventEffectiveOrderValue(event)) return [];
    const laterDailyExists = event.state === "reassigned" && data.closings.some((closing) => closing.status === "approved"
      && closing.businessDate.startsWith(month)
      && dailyClosingSubmissionOrderValue(closing) > introducerMonthEventEffectiveOrderValue(event)
      && (closing.casts || []).some((dailyCast) => aliasIds.has(dailyCast.masterId)));
    // 再設定イベントより後の店舗保存があれば、その日次snapshotが正となる。
    // 現在マスタとの差は、古いイベント同期不良として扱わない。
    if (laterDailyExists) return [];
    // 現在マスタは後月にも正当に変更される。対象月内に保存された変更だけを
    // event同期検査の対象とし、過去月snapshotを現在値で上書きしない。
    if (!Number.isFinite(Date.parse(cast.updatedAt)) || japanMonthFromTimestamp(cast.updatedAt) !== month) return [];
    const selectedIntroducer = cast.introducerId
      ? data.introducers.find((introducer) => introducer.id === cast.introducerId)
      : undefined;
    if (event.state === "deleted") {
      if (selectedIntroducer && selectedIntroducer.id !== event.deletedIntroducerId) {
        return [`${cast.name}は紹介者を再設定済みですが、当月の再設定履歴が同期されていません。キャストデータをもう一度保存してください。`];
      }
      return [];
    }
    if (!event.introducer || cast.introducerId !== event.introducer.id || !selectedIntroducer) {
      return [`${cast.name}の紹介者再設定履歴と現在のキャストデータが一致しません。キャストデータをもう一度保存してください。`];
    }
    if (instantValue(cast.updatedAt) > instantValue(event.updatedAt)) {
      const expectedSnapshot: NonNullable<IntroducerMonthEvent["introducer"]> = {
        id: selectedIntroducer.id,
        name: selectedIntroducer.name,
        feeType: selectedIntroducer.feeType,
        attendanceAdvisoryEnabled: Boolean(selectedIntroducer.attendanceAdvisoryEnabled),
        entryAdvisoryEnabled: Boolean(selectedIntroducer.entryAdvisoryEnabled),
        attendanceAdvisoryFee: selectedIntroducer.attendanceAdvisoryEnabled
          ? Number(cast.attendanceAdvisoryFee || 0)
          : 0,
        entryAdvisoryFee: selectedIntroducer.entryAdvisoryEnabled
          ? Number(cast.entryAdvisoryFee || 0)
          : 0,
      };
      if (event.castName !== cast.name
        || JSON.stringify(canonicalize(event.introducer)) !== JSON.stringify(canonicalize(expectedSnapshot))) {
        return [`${cast.name}の紹介者条件変更が当月の再設定履歴へ同期されていません。キャストデータをもう一度保存してください。`];
      }
    }
    return [];
  });
}

function introducerDeletionCommitConsistencyIssues(
  data: WorkspaceData,
  month: string,
  events: IntroducerMonthEvent[],
  commits: IntroducerDeletionCommit[],
) {
  const currentCasts = data.casts.filter((cast) => !(cast as CastRecord & { deletedAt?: string }).deletedAt);
  const castById = new Map(currentCasts.map((cast) => [cast.id, cast]));
  const hasMonthlyIntroducer = (cast: CastRecord) =>
    castIntroducerOverrideForAccounting(cast.id, castById, month, commits) !== undefined;
  const monthCommits = commits.filter((commit) => commit.month === month);
  const omittedIssues = monthCommits.flatMap((commit) => currentCasts
    .filter((cast) => cast.introducerId === commit.introducerId && !commit.linkedCastIds.includes(cast.id) && !hasMonthlyIntroducer(cast))
    .map((cast) => `${cast.name}が紹介者削除確定履歴の対象者一覧から欠落しています。紹介者削除履歴を確認してください。`));
  const synchronizationIssues = currentCasts.flatMap((cast): string[] => {
    if (hasMonthlyIntroducer(cast)) return [];
    const aliases = new Set([
      cast.id,
      cast.convertedFromTrialId,
      ...currentCasts.filter((candidate) => candidate.convertedToCastId === cast.id).map((candidate) => candidate.id),
    ].filter((value): value is string => Boolean(value)));
    const linkedCommits = monthCommits.filter((commit) =>
      commit.linkedCastIds.some((linkedId) => aliases.has(linkedId)));
    if (!linkedCommits.length) return [];
    // 後月に別紹介者へ変更した現在値で、削除月の確定履歴を再設定漏れと誤判定しない。
    if (!Number.isFinite(Date.parse(cast.updatedAt)) || japanMonthFromTimestamp(cast.updatedAt) !== month) return [];
    const latestCommit = deletionCommitForAliases(aliases, month, linkedCommits)!;
    const event = monthEventForCast(cast.id, data, month, events);
    const latestSpecial = [
      { kind: "commit" as const, order: latestCommit.completedAtMs, introducerId: latestCommit.introducerId },
      ...(event ? [{
        kind: "event" as const,
        order: introducerMonthEventEffectiveOrderValue(event),
        introducerId: event.state === "reassigned" ? event.introducer!.id : event.deletedIntroducerId,
        event,
      }] : []),
    ].sort((left, right) => left.order - right.order || (left.kind === "commit" ? 1 : -1)).at(-1)!;
    if (!cast.introducerId || cast.introducerId === latestSpecial.introducerId) return [];
    if (latestSpecial.kind === "event" && latestSpecial.event.state === "reassigned"
      && latestSpecial.event.introducer?.id === cast.introducerId) return [];
    return [`${cast.name}は削除済み紹介者から変更されていますが、当月の再設定履歴が同期されていません。キャストデータをもう一度保存してください。`];
  });
  return [...new Set([...omittedIssues, ...synchronizationIssues])];
}

function castAccountingAmountIssues(rewards: CastReward[]): string[] {
  return rewards.filter((reward) => additionalCastKeys.some((key) => reward[key] !== undefined)
    && (!snapshotSalesRewardBase(reward.salesRewardBase)
      || [reward.hourlyAndBack, reward.salesReward, reward.adoptedReward,
        reward.grossPay, reward.transportFee, reward.netPay].some((amount) => !Number.isSafeInteger(amount))))
    .map((reward) => `${reward.name}のキャストデータ入力を反映した計算額が処理可能な範囲を超えています。入力金額を確認してください。`);
}

function resolveAccountingExpenses(adjustments: MonthlyAdjustments, month: string, closings: DailyClosing[]) {
  try {
    if (adjustments.month !== month) throw new Error("経費入力と計算対象月が一致しません。");
    const inputs = validateAccountingExpenseInputs(adjustments.expenseInputs, month, closings);
    const total = inputs.reduce((sum, row) => sum + row.amount, 0);
    const approved = closings.filter((row) => row.status === "approved" && row.businessDate.startsWith(month));
    const tax = consumptionTaxForSales(approved.reduce((sum, row) => sum + row.sales.totalSales, 0), validateConsumptionTaxRate(adjustments.consumptionTaxRate));
    const fullTotal = total + tax + approved.reduce((sum, row) => sum
      + (row.expenses ?? []).reduce((expenseSum, expense) => expenseSum + expense.amount, 0)
      + row.dispatchCastPayment + row.dispatchStaffPayment + row.dispatchFee, 0)
      + (adjustments.liquorDeliveryAmount ?? approved.reduce((sum, row) => sum + row.liquorDeliveryAmount, 0))
      + adjustments.fixedExpenses.reduce((sum, row) => sum + row.amount, 0) + adjustments.cardFee;
    const issues = Number.isFinite(fullTotal) && fullTotal >= 0 && fullTotal <= Number.MAX_SAFE_INTEGER
      ? [] : ["経費の合計金額が処理可能な範囲を超えています。"];
    return { inputs, total, issues };
  } catch (error) {
    return { inputs: [] as AccountingExpenseInput[], total: 0, issues: [error instanceof Error ? error.message : "経費入力を確認できません。"] };
  }
}

export function calculateMonthlyAccounting(
  data: WorkspaceData & { archivedCasts?: CastRecord[]; archivedStaff?: StaffRecord[]; introducerMonthEvents?: IntroducerMonthEvent[]; introducerDeletionCommits?: IntroducerDeletionCommit[] },
  month: string,
  adjustments: MonthlyAdjustments,
  entryEvents: IntroducerEntryEvent[] = [],
  monthEvents: IntroducerMonthEvent[] = data.introducerMonthEvents ?? [],
  deletionCommits: IntroducerDeletionCommit[] = data.introducerDeletionCommits ?? [],
): MonthlyAccountingResults {
  const originalData = withArchivedMasters(data);
  const beauty = applyBeautyAllowances(originalData, month);
  const transport = applyTransport({ ...originalData, closings: beauty.closings }, month, adjustments);
  const calculationData = { ...originalData, closings: transport.closings };
  adjustments = transport.adjustments;
  const approved = calculationData.closings.filter((row) => row.status === "approved" && row.businessDate.startsWith(month));
  const castSalesReports = calculateCastSalesReports(calculationData.closings, calculationData.casts, month, adjustments);
  const castRewards = calculateCastRewards(calculationData.closings, calculationData.casts, month, adjustments, monthEvents, deletionCommits);
  const staffPayroll = calculateStaffPayroll(approved, adjustments, calculationData.staff, month);
  const employees = calculateEmployeePayments(approved, calculationData.staff, month, adjustments);
  const driverPayroll = calculateDriverPayroll(approved, adjustments.driverRemoteAllowance);
  const installmentIssues: string[] = [];
  const introducerPayments = calculateIntroducerPayments(castRewards, calculationData, month, entryEvents, monthEvents, deletionCommits, installmentIssues);
  const byCategory: Record<string, number> = {};
  approved.forEach((closing) => (closing.expenses ?? []).forEach((row) => {
    byCategory[row.category] = (byCategory[row.category] || 0) + row.amount;
  }));
  const dailyExpenseTotal = Object.values(byCategory).reduce((sum, value) => sum + value, 0);
  const dispatchCast = approved.reduce((sum, row) => sum + row.dispatchCastPayment, 0);
  const dispatchStaff = approved.reduce((sum, row) => sum + row.dispatchStaffPayment, 0);
  const dispatchFee = approved.reduce((sum, row) => sum + row.dispatchFee, 0);
  const dispatchTotal = dispatchCast + dispatchStaff + dispatchFee;
  const liquorDelivery = adjustments.liquorDeliveryAmount
    ?? approved.reduce((sum, row) => sum + row.liquorDeliveryAmount, 0);
  const fixed = adjustments.fixedExpenses.reduce((sum, row) => sum + row.amount, 0);
  const accountingExpenses = resolveAccountingExpenses(adjustments, month, calculationData.closings);
  const sales: MonthlySalesSummary = {
    cash: approved.reduce((sum, row) => sum + row.sales.cashSales, 0),
    card: approved.reduce((sum, row) => sum + row.sales.cardSales, 0),
    total: approved.reduce((sum, row) => sum + row.sales.totalSales, 0),
  };
  let consumptionTax = 0;
  let consumptionTaxRate: number | undefined;
  const accountingExpenseIssues = [...accountingExpenses.issues];
  try {
    consumptionTaxRate = validateConsumptionTaxRate(adjustments.consumptionTaxRate);
    consumptionTax = consumptionTaxForSales(sales.total, consumptionTaxRate);
  }
  catch (error) { accountingExpenseIssues.push(error instanceof Error ? error.message : "預かり消費税を計算できません。"); }
  const expenses: MonthlyExpenseSummary = {
    byCategory,
    dailyExpenseTotal,
    accountingExpenseInputs: accountingExpenses.inputs,
    accountingExpenseTotal: accountingExpenses.total,
    consumptionTax,
    ...(consumptionTaxRate === undefined ? {} : { consumptionTaxRate }),
    dispatchCast,
    dispatchStaff,
    dispatchFee,
    dispatchTotal,
    liquorDelivery,
    fixed,
    cardFee: adjustments.cardFee,
    total: dailyExpenseTotal + dispatchTotal + liquorDelivery + fixed + adjustments.cardFee + accountingExpenses.total + consumptionTax,
  };
  if (!Number.isFinite(expenses.total) || Math.abs(expenses.total) > Number.MAX_SAFE_INTEGER) {
    accountingExpenseIssues.push("経費の合計金額が処理可能な範囲を超えています。");
  }
  const balanceWithoutProfit = {
    cast: castRewards.reduce((sum, row) => sum + row.grossPay, 0),
    introducer: introducerPayments.reduce((sum, row) => sum + row.total, 0),
    staff: staffPayroll.reduce((sum, row) => sum + row.gross, 0) + employees.summary.allowanceTotal,
    driver: driverPayroll.reduce((sum, row) => sum + row.gross, 0),
    expenses: expenses.total,
  };
  const totalCosts = Object.values(balanceWithoutProfit).reduce((sum, value) => sum + value, 0);
  let cashFunding: CashFundingSummary | undefined;
  const cashFundingWarnings: string[] = [];
  try { cashFunding = summarizeCashFunding(calculationData.closings, month); }
  catch (error) { cashFundingWarnings.push(error instanceof Error ? error.message : "現金補充・返済の月次集計を確認できません。"); }
  return {
    approvedDays: new Set(approved.map((row) => row.businessDate)).size,
    castSalesReports,
    castRewards,
    introducerPayments,
    staffPayroll,
    employeePayments: employees.summary,
    driverPayroll,
    expenses,
    sales,
    balance: { ...balanceWithoutProfit, totalCosts, profit: sales.total - totalCosts },
    cashFunding,
    warnings: [...new Set([
      ...installmentIssues,
      ...beauty.issues,
      ...transport.issues,
      ...accountingExpenseIssues,
      ...employees.issues,
      ...resolveCastAccountingInputs(adjustments, calculationData.closings, calculationData.casts, month).issues,
      ...castAccountingAmountIssues(castRewards),
      ...monthlyAccountingWarnings(approved, calculationData.casts, month, calculationData.staff),
      ...cashLedgerIssues(calculationData.closings, month),
      ...cashFundingWarnings,
      ...effectiveIntroducerIssues(castRewards),
    ])],
  };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, canonicalize(child)]));
  }
  return value;
}

export async function monthlySourceFingerprint(
  data: WorkspaceData & { archivedCasts?: CastRecord[]; archivedStaff?: StaffRecord[]; introducerMonthEvents?: IntroducerMonthEvent[]; introducerDeletionCommits?: IntroducerDeletionCommit[] },
  month: string,
  adjustments: MonthlyAdjustments,
  entryEvents: IntroducerEntryEvent[] = [],
  monthEvents: IntroducerMonthEvent[] = data.introducerMonthEvents ?? [],
  deletionCommits: IntroducerDeletionCommit[] = data.introducerDeletionCommits ?? [],
) {
  const calculationData = withArchivedMasters(data);
  const source = canonicalize({
    month,
    // 計算方式だけが変わった場合も、旧画面のfingerprintと一致させない。
    snapshotSchemaVersion: MONTHLY_SNAPSHOT_SCHEMA_VERSION,
    calculationVersion: MONTHLY_CALCULATION_VERSION,
    // UIの未作成月(undefined)と確定APIの空月を同じ入力として扱う。
    transport: normalizeTransportMonth(data.transportMonths?.[month]),
    beauty: normalizeBeautyMonth(data.beautyMonths?.[month]),
    // updatedAtだけでなく計算へ入力される実値を含め、同一ミリ秒の更新や直接書込みも検出する。
    closings: calculationData.closings.filter((row) => row.businessDate.startsWith(month))
      .sort((left, right) => left.id.localeCompare(right.id)),
    // 営業日0の月も前月以前の未返済残高を繰り越す。現金管理開始前の
    // legacy残額も翌営業日の不足額を決めるため、確定時の競合検知へ含める。
    // 未来月はこの月の残高に影響しないので含めない。
    cashLedger: calculationData.closings.filter((row) => row.businessDate.slice(0, 7) <= month)
      .map((row) => ({ id: row.id, businessDate: row.businessDate, expectedClosingCash: row.cash.expectedClosingCash,
        ...(row.cash.funding === undefined ? {} : { funding: row.cash.funding }) }))
      .sort((left, right) => left.businessDate.localeCompare(right.businessDate) || left.id.localeCompare(right.id)),
    casts: [...calculationData.casts].sort((left, right) => left.id.localeCompare(right.id)),
    introducers: [...calculationData.introducers].sort((left, right) => left.id.localeCompare(right.id)),
    staff: [...calculationData.staff].sort((left, right) => left.id.localeCompare(right.id)),
    // 未設定と明示3%は同じ計算入力。UIと保存元の表現差だけで確定を拒否しない。
    adjustments: { ...adjustments, consumptionTaxRate: validateConsumptionTaxRate(adjustments.consumptionTaxRate) },
    entryEvents: entryEvents.filter((row) => row.month === month)
      .sort((left, right) => left.id.localeCompare(right.id)),
    introducerMonthEvents: monthEvents.filter((row) => row.month === month)
      .sort((left, right) => left.id.localeCompare(right.id)),
    introducerDeletionCommits: deletionCommits.filter((row) => row.month <= month)
      .sort((left, right) => left.id.localeCompare(right.id)),
  });
  return sha256Hex(JSON.stringify(source));
}

export function canFinalizeMonthlyAccounting(
  data: WorkspaceData & {
    archivedCasts?: CastRecord[];
    archivedStaff?: StaffRecord[];
    introducerEntryEvents?: IntroducerEntryEvent[];
    introducerMonthEvents?: IntroducerMonthEvent[];
    introducerDeletionCommits?: IntroducerDeletionCommit[];
  },
  month: string,
  adjustments: MonthlyAdjustments,
  blockUnresolvedDaily: boolean,
  entryEvents?: IntroducerEntryEvent[],
  monthEvents?: IntroducerMonthEvent[],
  deletionCommits?: IntroducerDeletionCommit[],
) {
  const originalData = withArchivedMasters(data);
  const beauty = applyBeautyAllowances(originalData, month);
  const transport = applyTransport({ ...originalData, closings: beauty.closings }, month, adjustments);
  const calculationData = { ...originalData, closings: transport.closings };
  adjustments = transport.adjustments;
  const resolvedEntryEvents = entryEvents ?? data.introducerEntryEvents ?? [];
  const resolvedMonthEvents = monthEvents ?? data.introducerMonthEvents ?? [];
  const resolvedDeletionCommits = deletionCommits ?? data.introducerDeletionCommits ?? [];
  const unclassified = findUnclassifiedLegacyBottles(calculationData.closings, month, adjustments);
  const unresolvedDaily = data.closings.filter((row) => row.businessDate.startsWith(month)
    && (row.status === "submitted" || row.status === "returned" || row.status === "withdrawn"));
  const approved = data.closings.filter((row) => row.businessDate.startsWith(month) && row.status === "approved");
  let castRewards: CastReward[];
  const castCalculationIssues: string[] = [];
  try {
    castRewards = calculateCastRewards(
      calculationData.closings,
      calculationData.casts,
      month,
      adjustments,
      resolvedMonthEvents,
      resolvedDeletionCommits,
    );
  } catch (error) {
    castRewards = [];
    castCalculationIssues.push(error instanceof Error ? error.message : "キャスト報酬・源泉所得税を計算できません。");
  }
  const businessDateCounts = new Map<string, number>();
  approved.forEach((row) => businessDateCounts.set(row.businessDate, (businessDateCounts.get(row.businessDate) || 0) + 1));
  const duplicateBusinessDates = [...businessDateCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([businessDate]) => `${businessDate}の承認済み日次データが複数あります。重複データを差し戻してから確定してください。`);
  const integrityIssues = [
    ...calculationData.casts.flatMap(cast => installmentIssue(cast, month) ?? []),
    ...castCalculationIssues,
    ...beauty.issues,
    ...transport.issues,
    ...resolveAccountingExpenses(adjustments, month, calculationData.closings).issues,
    ...resolveCastAccountingInputs(adjustments, calculationData.closings, calculationData.casts, month).issues,
    ...castAccountingAmountIssues(castRewards),
    ...approved.flatMap((row) => row.integrityIssues || []),
    ...cashLedgerIssues(calculationData.closings, month),
    ...duplicateBusinessDates,
    ...staffPayrollInputWarnings(approved, calculationData.staff, month),
    ...calculateEmployeePayments(approved, calculationData.staff, month, adjustments).issues,
    ...effectiveIntroducerIssues(castRewards),
    ...introducerSaveOrderIssues(calculationData, month, resolvedMonthEvents, resolvedDeletionCommits),
    ...introducerMonthEventConsistencyIssues(calculationData, month, resolvedMonthEvents, resolvedDeletionCommits),
    ...introducerDeletionCommitConsistencyIssues(calculationData, month, resolvedMonthEvents, resolvedDeletionCommits),
    ...introducerEntryEventConflicts(
      castRewards,
      calculationData,
      month,
      resolvedEntryEvents,
      resolvedMonthEvents,
      resolvedDeletionCommits,
    ),
  ];
  return {
    allowed: unclassified.length === 0 && integrityIssues.length === 0 && (!blockUnresolvedDaily || unresolvedDaily.length === 0),
    unclassified,
    unresolvedDaily,
    integrityIssues,
  };
}

export function buildMonthlySnapshot(
  month: string,
  revision: number,
  fingerprint: string,
  adjustments: MonthlyAdjustments,
  results: MonthlyAccountingResults,
  closings: DailyClosing[],
  userId: string,
  createdAt: string,
  castSalesRankingRoster?: CastSalesRankingRoster,
): MonthlyAccountingSnapshot {
  return {
    ...results,
    ...(castSalesRankingRoster === undefined ? {} : { castSalesRankingRoster }),
    schemaVersion: MONTHLY_SNAPSHOT_SCHEMA_VERSION,
    calculationVersion: MONTHLY_CALCULATION_VERSION,
    month,
    revision,
    sourceFingerprint: fingerprint,
    adjustmentsRevision: adjustments.revision || 0,
    approvedClosings: closings.filter((row) => row.status === "approved" && row.businessDate.startsWith(month))
      .map((row) => ({ id: row.id, checksum: row.checksum, updatedAt: row.updatedAt })),
    createdAt,
    createdBy: userId,
  };
}

export function castForEntryEvent(cast: CastRecord) {
  return Boolean(cast.status === "active" && cast.hiredAt && cast.introducerId && cast.entryAdvisoryFee && cast.entryAdvisoryFee > 0);
}
