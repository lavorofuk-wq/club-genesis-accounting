import { cashFundingDraftContext } from "@/domain/cash-funding";
import type { AccountingWorkspaceData as Workspace } from "@/domain/month-accounting";
import { staffCandidatesForBusinessDate, type CastRecord, type DailyCast, type DailyClosing, type DriverRecord, type StaffRecord } from "@/domain/gms";
import { castIntroducerForDisplay } from "@/domain/cast-monthly";
import { hasTrialDay, trialRateOnDate } from "@/domain/trial-days";
import { findRepeatTrials, trialHistory } from "@/components/trial-history";
import type { ShopDay, ShopTrialMatch, ShopWorkspace } from "@/domain/shop-data";

export class ShopInputError extends Error {}
export function ensure(value: unknown, message: string): asserts value {
  if (!value) throw new ShopInputError(message);
}

export function employedOn(person: { hiredAt?: string; departedAt?: string }, date: string) {
  return Boolean(person.hiredAt && person.hiredAt <= date && (!person.departedAt || person.departedAt >= date));
}

function empty(data: Workspace): Workspace {
  return { casts: [], staff: [], drivers: [], liquor: [], introducers: [], closings: [], adjustments: [],
    archivedCasts: [], archivedStaff: [], introducerEntryEvents: [], introducerMonthEvents: [], introducerDeletionCommits: [],
    cashFloat: data.cashFloat, monthSnapshots: [], monthStates: data.monthStates.filter(m => m.status !== "open")
      .map(({ month, status, revision }) => ({ month, status, revision, updatedAt: "", updatedBy: "" })) };
}

function workPerson(c: CastRecord): CastRecord {
  return { id: c.id, name: c.name, status: c.status, legalName: "", hourlyRates: {}, note: "", createdAt: "", updatedAt: c.updatedAt,
    hiredAt: c.hiredAt, departedAt: c.departedAt, convertedToCastId: c.convertedToCastId, convertedFromTrialId: c.convertedFromTrialId,
    deletedAt: c.deletedAt, entryCancelledAt: c.entryCancelledAt };
}
function driver(d: DriverRecord): DriverRecord {
  return { id: d.id, name: d.name, status: d.status, dailyRate: 0, hiredAt: d.hiredAt, departedAt: d.departedAt,
    note: "", createdAt: "", updatedAt: d.updatedAt };
}
function trialDayFields(person: CastRecord | StaffRecord, date: string) {
  return { trialDate: date, trialHourlyRate: trialRateOnDate(person, date) };
}

// 送迎・美容室は原本の配列番号で出勤者を照合するため、並べ替えや行の削除をしない。
function attendance(c: DailyClosing) {
  return { id: c.id, businessDate: c.businessDate, status: c.status, updatedAt: c.updatedAt,
    casts: c.casts.map(({ masterId, posCastId, kind, name, transportFee, beautyAllowance }) =>
      ({ masterId, posCastId, kind, name, transportFee, beautyAllowance })),
    drivers: c.drivers.map(({ driverId, name }) => ({ driverId, name })),
  } as DailyClosing;
}

function workView(data: Workspace, month: string): Workspace {
  const base = empty(data);
  const closings = data.closings.filter(c => c.businessDate.startsWith(month + "-")).map(attendance);
  const relevantIds = new Set(closings.flatMap(c => c.casts.map(r => r.masterId)));
  return { ...base, closings,
    casts: data.casts.filter(row => row.status !== "trial" || relevantIds.has(row.id)).map(workPerson),
    archivedCasts: data.archivedCasts.filter(row => row.entryCancelledAt).map(workPerson),
    drivers: data.drivers.map(driver),
    transportSettings: data.transportSettings, transportMonths: { [month]: data.transportMonths?.[month] },
    beautyMonths: { [month]: data.beautyMonths?.[month] },
    transportLegacyInputs: { [month]: (data.transportLegacyInputs?.[month] || [])
      .filter(row => row.kind === "transport").map(({ id, castId, castName, kind, amount, businessDate, attendanceClosingId, attendanceIndex }) =>
        ({ id, castId, castName, kind, amount, businessDate, attendanceClosingId, attendanceIndex, label: "送迎" })) },
    transportLegacyRemote: { [month]: data.transportLegacyRemote?.[month] || {} },
  } as Workspace;
}

// 差戻しに含まれる前日残額から前日の現金余剰を逆算できないよう、余剰分を渡さない。
function returnedCast(row: DailyCast): DailyCast {
  const { masterId, posCastId, name, kind, startTime, endTime, hours, hourlyRate, trialRateCorrected, honShimeiCount,
    banaiShimeiCount, dohanCount, dohanBack, honShimeiSales, jonaiExtensionSales, drinkSales, drinkAllocations,
    bottles, liquorCost, beautyAllowance, dailyPayment, advancePayment, transportFee } = row;
  return { masterId, posCastId, name, kind, startTime, endTime, hours, hourlyRate: kind === "trial" ? hourlyRate : 0,
    trialRateCorrected, honShimeiCount, banaiShimeiCount, dohanCount, dohanBack, honShimeiSales, jonaiExtensionSales,
    drinkSales, drinkAllocations, bottles, liquorCost, beautyAllowance, dailyPayment, advancePayment, transportFee };
}

function returnedCash(cash: DailyClosing["cash"]): DailyClosing["cash"] {
  const { cashSales, cardSales, totalSales, cashFloat, expenseAndPaymentTotal, expectedClosingCash,
    cashProfit, actualClosingCash, difference, funding: f } = cash;
  return { cashSales, cardSales, totalSales, cashFloat, expenseAndPaymentTotal, expectedClosingCash, cashProfit,
    actualClosingCash, difference, funding: f && {
      schema: f.schema, previousClosingId: f.previousClosingId, previousBusinessDate: f.previousBusinessDate,
      previousClosingCash: Math.min(f.previousClosingCash, cashFloat), openingShortfall: f.openingShortfall,
      openingPersonalDebt: f.openingPersonalDebt, companyReplenishment: f.companyReplenishment,
      personalReplenishment: f.personalReplenishment, companyTransfer: f.companyTransfer,
      personalRepayment: f.personalRepayment, closingPersonalDebt: f.closingPersonalDebt, confirmed: f.confirmed,
    } };
}

function returnedDay(c: DailyClosing): DailyClosing {
  const { id, businessDate, submissionId, checksum, sales, customers, nominations, expenses, staffDailyPaymentTotal,
    dispatchStaffPayment, dispatchCastPayment, dispatchFee, liquorDeliveryAmount, employeePayments, posSnapshot,
    cash, updatedAt, returnReason } = c;
  return { id, businessDate, submissionId, checksum, sales, customers, nominations, expenses, staffDailyPaymentTotal,
    dispatchStaffPayment, dispatchCastPayment, dispatchFee, liquorDeliveryAmount, employeePayments, posSnapshot,
    updatedAt, returnReason, status: "returned",
    cash: returnedCash(cash),
    casts: c.casts.map(returnedCast),
    staffWork: c.staffWork.map(({ staffId, name, kind, startTime, endTime, hours, hourlyRate, dailyPayment }) =>
      ({ staffId, name, kind, startTime, endTime, hours, hourlyRate: kind === "trial" ? hourlyRate : 0, dailyPayment })),
    drivers: c.drivers.map(({ driverId, name, dailyPayment }) => ({ driverId, name, dailyPayment, dailyRate: 0 })),
  };
}

export function shopWorkspace(data: Workspace, month: string): ShopWorkspace {
  const store = empty(data);
  store.closings = data.closings.filter(c => c.status === "returned").map(returnedDay);
  return { store, month, work: workView(data, month) };
}

export type DayQuery = {
  businessDate: string; closingId?: string; expectedUpdatedAt?: string;
  references: { name: string; kind: string }[];
  items: { kind: string; name: string; salePrice: number }[];
};

export function permittedDay(data: Workspace, date: string, id?: string, updatedAt?: string) {
  const existing = data.closings.find(c => c.businessDate === date);
  if (id || updatedAt) {
    ensure(existing?.status === "returned" && existing.id === id && existing.updatedAt === updatedAt,
      "差戻しの状態が変わりました。最新データを読み込んでください。");
  } else {
    ensure(!existing, "この営業日はすでに登録されています。変更は経理またはOPに差戻しを依頼してください。");
  }
  ensure(!data.monthStates.some(m => m.month === date.slice(0, 7) && m.status !== "open"),
    "月次確定済みまたは確定処理中のため編集できません。");
  return existing;
}

export function shopDay(data: Workspace, input: DayQuery): ShopDay {
  const { businessDate: date, closingId, expectedUpdatedAt, references, items } = input;
  const prior = permittedDay(data, date, closingId, expectedUpdatedAt);
  const cashFloat = prior?.cash.cashFloat ?? data.cashFloat;
  const cashContext = cashFundingDraftContext(data.closings, date, cashFloat, prior?.id);
  const previousCashChanged = Boolean(prior?.cash.funding && prior.cash.funding.previousClosingCash !== cashContext.previousClosingCash);
  cashContext.previousClosingCash = Math.min(cashContext.previousClosingCash, cashFloat);
  const work = workView(data, date.slice(0, 7));
  const matches = data.casts.filter(row => references.some(ref => ref.name === row.name
    && (ref.kind === "trial" ? row.status === "trial" && hasTrialDay(row, date)
      : ref.kind === "regular" && row.status !== "trial" && employedOn(row, date))));
  work.casts = matches.map(c => ({
    ...workPerson(c), ...(c.status === "trial" && {
      ...trialDayFields(c, date),
      legalName: matches.some(other => other !== c && other.name === c.name && other.status === "trial") ? c.legalName : "",
    }),
  }));
  work.staff = staffCandidatesForBusinessDate(data.staff, data.archivedStaff, date).map(s => ({
    id: s.id, name: s.name, status: s.status, employmentType: s.employmentType, hiredAt: s.hiredAt,
    departedAt: s.departedAt, note: "", createdAt: "", updatedAt: s.updatedAt,
    ...(s.status === "trial" && trialDayFields(s, date)),
  }));
  work.drivers = work.drivers.filter(d => employedOn(d, date));
  work.liquor = data.liquor.filter(row => items.some(i => i.kind === row.kind && i.name === row.name && i.salePrice === row.salePrice))
    .map(({ id, name, kind, salePrice, costPrice }) => ({ id, name, kind, salePrice, costPrice, createdAt: "", updatedAt: "" }));
  work.introducers = data.introducers.map(({ id, name }) => ({ id, name } as Workspace["introducers"][number]));
  return { data: work, cashContext, previousCashChanged, duplicate: false };
}

export function searchTrial(data: Workspace, kind: "cast" | "staff", date: string, name: string): ShopTrialMatch[] {
  return findRepeatTrials(kind === "cast" ? data.casts : data.staff, name, date).map(p => {
    const last = trialHistory(p, data.closings).filter(d => d.date < date).at(-1)!;
    const common = { id: p.id, name: p.name, note: p.note, status: p.status, createdAt: "", updatedAt: p.updatedAt };
    return { person: "legalName" in p ? { ...common, legalName: p.legalName, hourlyRates: {} } : common,
      previous: { date: last.date, rate: last.rate },
      introducer: "legalName" in p ? castIntroducerForDisplay(p, date.slice(0, 7), data)?.name : undefined };
  });
}
