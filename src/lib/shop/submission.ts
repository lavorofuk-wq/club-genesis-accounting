import { EXPENSE_LABELS } from "@/domain/accounting-expenses";
import { cashFundingDraftContext, cashFundingIssues, sameCashReconciliation } from "@/domain/cash-funding";
import { dailyCastIntroducer } from "@/domain/cast-monthly";
import { normalizeDailyEmployeePayments } from "@/domain/employee-payments";
import { buildDailyCasts, rateForMonth, staffCandidatesForBusinessDate, type DailyCast, type DailyClosing } from "@/domain/gms";
import type { AccountingWorkspaceData as Workspace } from "@/domain/month-accounting";
import { STAFF_MONTHLY_RATES_START_MONTH, staffMonthlyRateForMonth } from "@/domain/staff-rates";
import { hasTrialDay, realBusinessDate, trialRateOnDate } from "@/domain/trial-days";
import { employedOn, ensure, permittedDay, ShopInputError } from "./projection";

function checkId(id: unknown) {
  ensure(typeof id === "string" && /^[A-Za-z0-9_-]{1,768}$/.test(id)
    && !Object.hasOwn(Object.prototype, id) && id !== "prototype", "日次または登録者のIDが正しくありません。");
}

// POS原本のチェックサムを維持しつつ、Firebaseの特殊キーや不正な階層は受け付けない。
function checkKeys(value: unknown, depth = 0) {
  if (!value || typeof value !== "object") return;
  ensure(depth < 32, "日次のデータ階層が深すぎます。");
  for (const [key, child] of Object.entries(value)) {
    ensure(key && !/[.#$/[\]\u0000-\u001f\u007f]/.test(key)
      && !["__proto__", "constructor", "prototype"].includes(key), "日次に保存できない項目名があります。");
    checkKeys(child, depth + 1);
  }
}

function restoreCash(data: Workspace, value: DailyClosing, prior?: DailyClosing): DailyClosing["cash"] {
  const cash = value.cash, funding = cash?.funding;
  const float = prior?.cash.cashFloat ?? data.cashFloat;
  ensure(funding && cash.cashFloat === float, "設定つり銭と補充・返済の記録を再確認してください。");
  const context = cashFundingDraftContext(data.closings, value.businessDate, float, prior?.id);
  ensure(funding.previousClosingId === context.previousClosingId && funding.previousBusinessDate === context.previousBusinessDate
    && funding.previousClosingCash === Math.min(context.previousClosingCash, float)
    && funding.openingShortfall === context.openingShortfall
    && (context.openingPersonalDebt === null || context.openingPersonalDebt === funding.openingPersonalDebt),
  "前営業日の繰越が変わりました。最新の前提で現金を再確認してください。");
  const { cashSales, cardSales, totalSales, cashFloat, expenseAndPaymentTotal, expectedClosingCash, cashProfit, actualClosingCash, difference } = cash;
  const { schema, confirmed, companyReplenishment, personalReplenishment, companyTransfer, personalRepayment, closingPersonalDebt } = funding;
  const restored = { cashSales, cardSales, totalSales, cashFloat, expenseAndPaymentTotal, expectedClosingCash, cashProfit, actualClosingCash, difference,
    funding: { ...context, openingPersonalDebt: funding.openingPersonalDebt,
      schema, confirmed, companyReplenishment, personalReplenishment, companyTransfer, personalRepayment, closingPersonalDebt } };
  const issues = cashFundingIssues(restored);
  ensure(issues.length === 0, issues[0]);
  if (prior && !sameCashReconciliation(prior.cash, restored)) {
    ensure(typeof value.cashRevisionReason === "string" && value.cashRevisionReason.trim(),
      "現金記録の変更理由を入力してください。前営業日に変更があった場合は最新の前提を再確認してください。");
  }
  return restored;
}

function restoreCasts(data: Workspace, value: DailyClosing, prior?: DailyClosing) {
  const date = value.businessDate, month = date.slice(0, 7);
  const people = new Map(data.casts.map(row => [row.id, row]));
  const cancelled = new Set(data.archivedCasts.filter(row => row.entryCancelledAt).map(row => row.id));
  const shifts = new Map(value.posSnapshot.castWork.map(row => [row.castId, row]));
  // 新規時は入力できない本数・同伴バックを画面の算出元と照合する。再送で旧日次に新計算を強制しない。
  const derived = prior ? undefined : new Map(buildDailyCasts(value.posSnapshot, {}, [], {}).map(row => [row.posCastId, row]));
  const assigned = new Set<string>();
  const casts = value.casts.map((row): DailyCast => {
    const { masterId, posCastId, name, kind, startTime, endTime, hours, trialRateCorrected, honShimeiCount,
      banaiShimeiCount, dohanCount, dohanBack, honShimeiSales, jonaiExtensionSales, drinkSales, liquorCost,
      beautyAllowance, dailyPayment, advancePayment, transportFee } = row;
    checkId(masterId);
    const shift = shifts.get(posCastId);
    ensure((kind === "regular" || kind === "trial") && shift?.castName === name && shift.castType === kind
      && shift.startTime === startTime && shift.endTime === endTime && shift.hours === hours,
      "キャストの名前・区分・勤務がPOS原本と一致しません。");
    ensure(!cancelled.has(masterId), "入店取消済みのキャストが含まれています。再照合してください。");
    if (derived) {
      const source = derived.get(posCastId);
      ensure(source && source.honShimeiCount === honShimeiCount && source.banaiShimeiCount === banaiShimeiCount
        && source.dohanCount === dohanCount && source.dohanBack === dohanBack, "指名または同伴の内容がPOS原本と一致しません。");
      ensure(beautyAllowance === 0 && transportFee === 0, "美容室手当と送迎代はそれぞれの専用画面から登録してください。");
    }
    // 差戻しの保存済み照合は、退店・削除後も同一のPOS行と本人にだけ引き継ぐ。
    const saved = prior?.casts.find(c => c.posCastId === posCastId && c.masterId === masterId && c.kind === kind && c.name === name);
    const cast = people.get(masterId);
    ensure(saved || (cast && !cast.deletedAt && !cast.entryCancelledAt && cast.name === name
      && (kind === "trial" ? cast.status === "trial" && hasTrialDay(cast, date)
        : cast.status !== "trial" && employedOn(cast, date))), "キャストの登録内容と営業日・名前・区分が一致しません。再照合してください。");
    let hourlyRate = saved?.hourlyRate ?? rateForMonth(cast?.hourlyRates || {}, month);
    if (kind === "trial") {
      ensure(!assigned.has(masterId), "同じ体入キャストの重複登録はできません。");
      assigned.add(masterId);
      hourlyRate = row.hourlyRate;
      ensure(Number.isSafeInteger(hourlyRate) && hourlyRate > 0
        && (trialRateCorrected === true || hourlyRate === (saved?.hourlyRate ?? trialRateOnDate(cast, date))),
        "体入キャストの登録時給を再確認してください。");
    } else {
      ensure(trialRateCorrected === undefined, "在籍キャストの体入時給は変更できません。");
      ensure(Number.isFinite(hourlyRate) && hourlyRate > 0, "在籍キャストの時給を経理またはOPに確認してください。");
    }
    const introducer = saved ? saved.introducer : dailyCastIntroducer(cast, month, data.introducers);
    ensure(Array.isArray(row.bottles) && Array.isArray(row.drinkAllocations), "キャストの商品明細を確認してください。");
    const bottles = row.bottles.map(({ itemId, sourceKey, name, kind, quantity, salesAmount, costAmount, backAmount, specialCost }) =>
      ({ itemId, sourceKey, name, kind, quantity, salesAmount, costAmount, backAmount, specialCost }));
    const drinkAllocations = row.drinkAllocations.map(({ itemId, sourceKey, name, quantity, salesAmount, backAmount }) =>
      ({ itemId, sourceKey, name, quantity, salesAmount, backAmount }));
    return { masterId, posCastId, name, kind, startTime, endTime, hours, hourlyRate, trialRateCorrected, honShimeiCount,
      banaiShimeiCount, dohanCount, dohanBack, honShimeiSales, jonaiExtensionSales, drinkSales, drinkAllocations, bottles,
      liquorCost, beautyAllowance, dailyPayment, advancePayment, transportFee, introducer };
  });
  const included = new Set(casts.map(row => row.posCastId));
  ensure(included.size === casts.length && value.posSnapshot.castWork.every(row => row.castType !== "regular" || included.has(row.castId)),
    "POS原本の在籍キャスト勤務に不足または重複があります。");
  return casts;
}

function restoreStaff(data: Workspace, value: DailyClosing, prior?: DailyClosing) {
  const date = value.businessDate, month = date.slice(0, 7);
  const candidates = staffCandidatesForBusinessDate(data.staff, data.archivedStaff, date);
  const workers = new Set<string>();
  const staffWork = value.staffWork.map(({ staffId, name, kind, startTime, endTime, hours, hourlyRate: enteredRate, dailyPayment }) => {
    checkId(staffId);
    ensure(!workers.has(staffId), "同じスタッフの勤務が重複しています。");
    workers.add(staffId);
    const saved = prior?.staffWork.find(s => s.staffId === staffId && s.kind === kind && s.name === name);
    const staff = candidates.find(s => s.id === staffId && s.name === name && s.employmentType !== "employee"
      && (kind === "trial" ? s.status === "trial" : s.status !== "trial"));
    ensure((kind === "regular" || kind === "trial") && (saved || staff)
      && !data.staff.some(s => s.id === staffId && s.employmentType === "employee"), "スタッフの登録内容と営業日・名前・区分が一致しません。");
    const kept = saved && (month < STAFF_MONTHLY_RATES_START_MONTH || !staff
      || (saved.startTime === startTime && saved.endTime === endTime && saved.hours === hours));
    const hourlyRate = kind === "trial" ? enteredRate : kept ? saved.hourlyRate
      : month < STAFF_MONTHLY_RATES_START_MONTH ? staff?.hourlyRate ?? 0 : staffMonthlyRateForMonth(staff, month);
    ensure(Number.isFinite(hourlyRate) && hourlyRate > 0 && (kind !== "trial" || Number.isSafeInteger(hourlyRate)),
      "スタッフの時給を確認できません。登録内容を経理またはOPに確認してください。");
    return { staffId, name, kind, startTime, endTime, hours, hourlyRate, dailyPayment };
  });
  const employeePayments = normalizeDailyEmployeePayments(value.employeePayments);
  const recorded = normalizeDailyEmployeePayments(prior?.employeePayments ?? prior?.employeePaymentsJson);
  for (const { staffId, name } of employeePayments) {
    checkId(staffId);
    const staff = data.staff.find(s => s.id === staffId);
    const saved = recorded.some(s => s.staffId === staffId && s.name === name);
    ensure(!workers.has(staffId) && (!staff || staff.employmentType === "employee") && (saved ||
      (staff && !staff.deletedAt && staff.status !== "trial" && staff.name === name && employedOn(staff, date))),
      "社員日払いの対象者と営業日・名前・区分が一致しません。");
  }
  return { staffWork, employeePayments };
}

/** 店舗が入力する項目だけを通し、非公開の単価・紹介条件・繰越額を正本から補う。保存時にも再度原本を照合する。 */
export function prepareShopSubmission(data: Workspace, value: DailyClosing, expectedUpdatedAt?: string): DailyClosing {
  try {
    ensure(value && realBusinessDate(value.businessDate) && value.status === "submitted", "営業日または送信状態が正しくありません。");
    const { id, businessDate, submissionId, checksum, posSnapshot, updatedAt, cashRevisionReason,
      staffDailyPaymentTotal, dispatchStaffPayment, dispatchCastPayment, dispatchFee, liquorDeliveryAmount } = value;
    checkId(id);
    ensure(expectedUpdatedAt === undefined || typeof expectedUpdatedAt === "string" && expectedUpdatedAt.length > 0,
      "再編集元の更新情報を確認してください。");
    const prior = permittedDay(data, businessDate, expectedUpdatedAt ? id : undefined, expectedUpdatedAt);
    ensure(prior || (id === "daily_" + businessDate.replaceAll("-", "") && !data.closings.some(c => c.id === id)),
      "営業日と新規送信IDが一致しません。");
    ensure(posSnapshot?.businessDate === businessDate && posSnapshot.submissionId === submissionId && posSnapshot.checksum === checksum,
      "営業日または識別情報がPOS原本と一致しません。");
    ensure(Array.isArray(value.casts) && Array.isArray(value.staffWork) && Array.isArray(value.drivers)
      && Array.isArray(value.expenses) && (value.employeePayments === undefined || Array.isArray(value.employeePayments))
      && value.employeePaymentsJson === undefined, "店舗入力の明細が不完全です。");
    ensure(cashRevisionReason === undefined || typeof cashRevisionReason === "string", "現金記録の変更理由を確認してください。");
    checkKeys(value);
    const casts = restoreCasts(data, value, prior);
    const { staffWork, employeePayments } = restoreStaff(data, value, prior);
    const drivers = value.drivers.map(({ driverId, name, dailyPayment }) => {
      checkId(driverId);
      const saved = prior?.drivers.find(d => d.driverId === driverId && d.name === name);
      const driver = data.drivers.find(d => d.id === driverId && d.name === name && employedOn(d, businessDate));
      const dailyRate = saved?.dailyRate ?? driver?.dailyRate;
      ensure(typeof dailyRate === "number" && Number.isFinite(dailyRate) && dailyRate > 0,
        "ドライバーの登録内容と営業日・名前・日給が一致しません。");
      return { driverId, name, dailyPayment, dailyRate };
    });
    ensure(new Set(drivers.map(row => row.driverId)).size === drivers.length, "同じドライバーの勤務が重複しています。");
    const expenses = value.expenses.map(({ id, category, payee, amount, personId, personName }) => {
      ensure(typeof category === "string" && Object.hasOwn(EXPENSE_LABELS, category), "経費の勘定科目を確認してください。");
      return { id, category, payee, amount, personId, personName };
    });
    const { cashSales, cardSales, totalSales, discountTotal, taxServiceTotal } = value.sales;
    const { groupCount, totalCustomers, customerUnitPrice } = value.customers;
    const { honShimeiCount, jonaiCount } = value.nominations;
    return { id, businessDate, status: "submitted", submissionId, checksum, posSnapshot, updatedAt, cashRevisionReason,
      sales: { cashSales, cardSales, totalSales, discountTotal, taxServiceTotal },
      customers: { groupCount, totalCustomers, customerUnitPrice }, nominations: { honShimeiCount, jonaiCount },
      casts, staffWork, employeePayments, drivers, expenses, staffDailyPaymentTotal, dispatchStaffPayment, dispatchCastPayment,
      dispatchFee, liquorDeliveryAmount, cash: restoreCash(data, value, prior) };
  } catch (error) {
    if (error instanceof ShopInputError) throw error;
    throw new ShopInputError("店舗データの明細または前営業日の現金記録を確認できません。経理またはOPに確認を依頼してください。");
  }
}
