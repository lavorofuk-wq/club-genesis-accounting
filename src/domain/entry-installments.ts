import type { CastRecord, IntroducerFeeType, IntroducerRecord } from "./gms";
import { castIntroducerOverrideForMonth, isCastMonth } from "./cast-monthly";
import type { AccountingMonthState, IntroducerPaymentRow } from "./month-accounting";

export type EntryInstallmentMonth = {
  amount: number;
  introducerId: string;
  introducerName: string;
  feeType: IntroducerFeeType;
  cancelled?: "departed" | "manual";
};
export type EntryInstallments = {
  total: number;
  order: string[];
  months: Record<string, EntryInstallmentMonth>;
};
export type EntryPlanEdit = {
  mode: "single" | "split";
  total?: number;
  amounts?: number[];
  action?: "keep" | "transfer" | "cancel";
};
export type PlanStates = Record<string, Pick<AccountingMonthState, "status" | "currentSnapshotRevision">>;

const yen = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const feeTypes = new Set<IntroducerFeeType>(["none", "sales10", "netSales10", "gross10", "higherSalesGross10", "higherNetSalesGross10"]);
const locked = (states: PlanStates, month: string) => Boolean(states[month] && states[month].status !== "open");

export function installmentMonths(firstMonth: string, count: number): string[] {
  if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(firstMonth) || !Number.isInteger(count) || count < 2 || count > 6) return [];
  const [year, month] = firstMonth.split("-").map(Number);
  const start = year * 12 + month - 1;
  if (start + count > 120000) return [];
  return Array.from({ length: count }, (_, i) =>
    `${Math.floor((start + i) / 12)}-${String((start + i) % 12 + 1).padStart(2, "0")}`);
}

/** 削除の確認と直前の照合に使う。歩合の月度設定と分割の支払先は独立して判定する。 */
export function castsForIntroducerDeletion(casts: CastRecord[], introId: string, deletionMonth: string): CastRecord[] {
  return casts.filter(cast => {
    if (cast.entryCancelledAt) return false;
    if (Object.values(cast.entryInstallments?.months ?? {}).some(row => row?.introducerId === introId && !row.cancelled)) return true;
    if (cast.deletedAt) return false;
    const current = castIntroducerOverrideForMonth(cast, deletionMonth);
    if (cast.introducerId === introId || (current && current.id === introId)) return true;
    return Object.entries(cast.monthlyIntroducers ?? {}).some(([key, terms]) =>
      isCastMonth(key) && key > deletionMonth && terms && terms.id === introId);
  });
}

export function assertEntryInstallments(plan: EntryInstallments, firstMonth: string) {
  const invalid = () => new Error("入店顧問料の分割月・金額・支払先を確認してください。");
  if (!plan || !yen(plan.total) || plan.total < 1 || !Array.isArray(plan.order) || !plan.months) throw invalid();
  const expected = installmentMonths(firstMonth, plan.order.length);
  if (!expected.length || Object.keys(plan.months).length !== expected.length) throw invalid();
  let sum = 0;
  for (const [i, month] of expected.entries()) {
    const row = plan.months[month];
    if (plan.order[i] !== month || !row || !yen(row.amount) || typeof row.introducerId !== "string"
      || !row.introducerId.trim() || typeof row.introducerName !== "string" || !row.introducerName.trim()
      || !feeTypes.has(row.feeType) || (row.cancelled !== undefined && !["departed", "manual"].includes(row.cancelled))) throw invalid();
    sum += row.amount;
  }
  if (sum !== plan.total) throw new Error("入店顧問料の合計と各月の金額合計が一致しません。");
}

/** 旧確定行は追加項目がないため、そのまま読めるようにする。 */
export function validPaymentAdvisories(row: Partial<Record<keyof IntroducerPaymentRow, unknown>>): boolean {
  if (row.adopted === "紹介料発生なし" && row.feeType !== "none") return false;
  if (row.adopted === "入店顧問料のみ" && ([row.salesFee, row.grossFee, row.attendanceAdvisory].some(n => n !== undefined && n !== 0)
    || row.total !== row.advisory)) return false;
  if ((row.attendanceAdvisoryEnabled !== undefined && typeof row.attendanceAdvisoryEnabled !== "boolean")
    || (row.entryAdvisoryEnabled !== undefined && typeof row.entryAdvisoryEnabled !== "boolean")
    || (row.attendanceAdvisoryEnabled === false && row.attendanceAdvisory !== 0)
    || (row.entryAdvisoryEnabled === false && row.entryAdvisory !== 0)) return false;
  if (row.feeType === "none" && (row.salesFee !== 0 || row.grossFee !== 0 || row.total !== row.advisory
    || (row.adopted !== "紹介料発生なし" && row.adopted !== "入店顧問料のみ"))) return false;
  if (row.entryInstallment === undefined) return true;
  if (!row.entryInstallment || typeof row.entryInstallment !== "object" || row.entryAdvisoryEnabled !== true) return false;
  const { total, remaining, index, count } = row.entryInstallment as Record<string, unknown>;
  return yen(total) && total > 0 && yen(remaining) && yen(index) && yen(count) && yen(row.entryAdvisory)
    && count >= 2 && count <= 6 && index >= 1 && index <= count && (index !== count || remaining === 0)
    && row.entryAdvisory + remaining <= total;
}

export function setDepartureOnPlan(plan: EntryInstallments, departure: string | undefined, states: PlanStates) {
  const months = { ...plan.months };
  for (const m of plan.order) {
    const row = months[m];
    if (departure && m > departure && !row.cancelled) {
      if (locked(states, m)) throw new Error(`${m}月度の入店顧問料は確定済みまたは確定処理中です。先に月次確定を解除してください。`);
      months[m] = { ...row, cancelled: "departed" };
    } else if (!departure && row.cancelled === "departed" && !locked(states, m)) {
      const { cancelled: _, ...restored } = row;
      months[m] = restored;
    }
  }
  return { ...plan, months };
}

export type EntryPlanChange = {
  before: CastRecord | null;
  hiredMonth: string;
  selectedMonth: string;
  introducer: IntroducerRecord | null;
  changingIntroducer: boolean;
  edit?: EntryPlanEdit;
  states: PlanStates;
  payees?: ReadonlySet<string>;
};

/** 保存済みの金額・支払先を基準に再構成する。フォームから受けた明細を直接保存しない。 */
export function resolveEntryPlan({ before, hiredMonth, selectedMonth, introducer, changingIntroducer, edit, states, payees }: EntryPlanChange): EntryInstallments | undefined {
  const old = before?.entryInstallments;
  if (old) assertEntryInstallments(old, before!.hiredAt?.slice(0, 7) ?? "");
  if (!old && (!edit || edit.mode === "single")) return undefined;
  const inactive = (row: EntryInstallmentMonth) => row.cancelled || (payees && !payees.has(row.introducerId));
  const fixed = old?.order.some(m => locked(states, m) || inactive(old.months[m]));
  if (old && old.order[0] !== hiredMonth) throw new Error("入店顧問料の分割中は採用月を変更できません。");
  const due = old?.order.filter(m => m >= selectedMonth && !locked(states, m) && !inactive(old.months[m])) ?? [];
  if (changingIntroducer && due.length && !edit?.action) throw new Error("入店顧問料の残額の処理方法を選択してください。");
  if (edit?.action && (!changingIntroducer || !["keep", "transfer", "cancel"].includes(edit.action))) {
    throw new Error("分割入店顧問料の変更内容を再確認してください。");
  }
  if (!edit) return old;
  if (edit.mode === "single") {
    if (fixed || selectedMonth !== hiredMonth || edit.action) throw new Error("この分割入店顧問料は一括に変更できません。");
    return undefined;
  }
  if (edit.mode !== "split") throw new Error("入店顧問料の発生方法を選択してください。");
  const amounts = edit.amounts ?? old?.order.map(m => old.months[m].amount);
  const total = edit.total ?? old?.total;
  if (!amounts || !Array.isArray(amounts) || !yen(total) || total < 1) throw new Error("入店顧問料の合計は1円以上とし、各月の金額を入力してください。");
  const order = installmentMonths(hiredMonth, amounts.length);
  if (!order.length) throw new Error("入店顧問料の分割は採用月から2〜6カ月で設定してください。");
  if ((!old || old.total !== total || old.order.length !== order.length) && (fixed || selectedMonth !== hiredMonth)) {
    throw new Error("分割総額・月数を変更できません。未確定の各月の配分を確認してください。");
  }
  const months: EntryInstallments["months"] = {};
  for (const [i, m] of order.entries()) {
    const previous = old?.months[m];
    if (locked(states, m) || (previous && inactive(previous))) {
      if (!previous || previous.amount !== amounts[i]) throw new Error(`${m}月度は確定済み・確定処理中・取消済みの金額を変更できません。`);
      months[m] = previous;
      continue;
    }
    const action = m >= selectedMonth ? edit.action : undefined;
    if (previous && action !== "transfer") {
      months[m] = { ...previous, amount: amounts[i], ...(action === "cancel" ? { cancelled: "manual" as const } : {}) };
    } else {
      if (!introducer?.entryAdvisoryEnabled) throw new Error("入店顧問料を設定できる紹介者を選択してください。");
      months[m] = { amount: amounts[i], introducerId: introducer.id, introducerName: introducer.name, feeType: introducer.feeType };
    }
  }
  const result = { total, order, months };
  assertEntryInstallments(result, hiredMonth);
  return before?.departedAt ? setDepartureOnPlan(result, before.departedAt.slice(0, 7), states) : result;
}
