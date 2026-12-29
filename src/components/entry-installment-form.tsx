"use client";

import { installmentMonths, type EntryInstallments, type EntryPlanEdit } from "@/domain/entry-installments";
import type { CastRecord, IntroducerRecord } from "@/domain/gms";
import type { AccountingMonthState } from "@/domain/month-accounting";
import { Field, MoneyInput, yen } from "./ui";

// 金額は確定するまで文字列で持つ。空欄を0円に変換したり、小数を切り捨てたりしない。
export type EntryDraft = {
  mode: "single" | "split";
  total: string;
  amounts: string[];
  action?: EntryPlanEdit["action"];
};

type EditorInput = {
  plan?: EntryInstallments;
  draft: EntryDraft | null;
  hireMonth: string;
  month: string;
  states: AccountingMonthState[];
  originalId?: string;
  target?: IntroducerRecord;
  payees?: IntroducerRecord[];
  changed: boolean;
  singleAmount?: number;
};

const monthLabel = (key: string) => `${key.slice(0, 4)}年${Number(key.slice(5))}月度`;
const isLocked = (states: AccountingMonthState[], month: string) =>
  states.some(state => state.month === month && state.status !== "open");
const filled = (text: string) => /^\d+$/.test(text) && Number.isSafeInteger(Number(text));
const sum = (amounts: number[]) => amounts.reduce((total, amount) => total + amount, 0);

export function entryEditor(input: EditorInput) {
  const { plan, hireMonth, month, target, states, changed, originalId, singleAmount } = input;
  const draft: EntryDraft = input.draft ?? {
    mode: plan ? "split" : "single",
    total: String(plan?.total ?? singleAmount ?? ""),
    amounts: plan ? plan.order.map(key => String(plan.months[key].amount)) : ["", ""],
  };
  const inactive = (key: string) => {
    const row = plan?.months[key];
    return Boolean(row && (row.cancelled || (input.payees && !input.payees.some(person => person.id === row.introducerId))));
  };
  const pending = plan?.order.filter(key => key >= month && !isLocked(states, key) && !inactive(key)) ?? [];
  const assigning = Boolean(plan && pending.length && changed && originalId !== target?.id);
  const fixed = month !== hireMonth || isLocked(states, hireMonth)
    || Boolean(plan?.order.some(key => inactive(key) || isLocked(states, key)));
  const months = installmentMonths(hireMonth, draft.amounts.length);
  const amounts = draft.amounts.map(text => filled(text) ? Number(text) : 0);
  const entered = sum(amounts);
  const diff = (filled(draft.total) ? Number(draft.total) : 0) - entered;
  const planChanged = draft.mode === "split" && (!plan || Number(draft.total) !== plan.total ||
    months.length !== plan.order.length || months.some((key, index) => plan.months[key]?.amount !== amounts[index]));
  const isFixedMonth = (key: string) => inactive(key) || isLocked(states, key);
  let issue = "";
  let edit: EntryPlanEdit | undefined;
  if (assigning) {
    if (!draft.action) issue = "未確定分の入店顧問料の扱いを選択してください。";
    else if (draft.action === "transfer" && !target?.entryAdvisoryEnabled) issue = "入店顧問料を引き継げる紹介者を選択してください。";
    else edit = { mode: "split", action: draft.action };
  } else if (draft.mode === "split") {
    if (!months.length) issue = "分割期間は採用月から2〜6カ月で設定してください。";
    else if (!draft.total || draft.amounts.some(text => text === "")) issue = "合計と各月の金額を入力してください。発生しない月は0円を入力します。";
    else if (!filled(draft.total) || !draft.amounts.every(filled) || !Number.isSafeInteger(entered)) issue = "金額は0円以上の整数で入力してください。";
    else if (Number(draft.total) < 1) issue = "合計入店顧問料は1円以上で入力してください。";
    else if (diff !== 0) issue = diff > 0 ? `${yen.format(diff)} 不足しています。` : `${yen.format(-diff)} 超過しています。`;
    else if (planChanged && fixed && (!plan || plan.total !== Number(draft.total) || plan.order.length !== months.length)) issue = "分割の合計金額と月数は変更できません。";
    else if (!target?.entryAdvisoryEnabled && months.some(key => !plan?.months[key])) issue = "現在の紹介者には新しい入店顧問料を設定できません。";
    else if (planChanged && months.some((key, index) => isFixedMonth(key) && plan?.months[key]?.amount !== amounts[index])) issue = "確定処理中・確定済み・取消済みの月は変更できません。";
    else if (planChanged) edit = { mode: "split", total: Number(draft.total), amounts };
  } else if (plan) {
    if (fixed) issue = "この分割は一括に変更できません。";
    else edit = { mode: "single" };
  }
  return { ...input, draft, months, isFixedMonth, inactive, fixed, entered, diff, edit, issue, assigning, pending };
}

type Props = {
  editor: ReturnType<typeof entryEditor>;
  onDraft: (draft: EntryDraft) => void;
  onSingle: (amount: number) => void;
};

export function EntryInstallmentForm({ editor, onDraft, onSingle }: Props) {
  const { draft, months, pending, plan, singleAmount, target, fixed, entered, diff, issue, assigning } = editor;
  if (assigning && plan) {
    const options = [
      { action: "keep", label: "現在の支払先へ引き続き計上" },
      ...(target?.entryAdvisoryEnabled ? [{ action: "transfer" as const, label: `${target.name}へ引き継ぐ` }] : []),
      { action: "cancel", label: "対象月以降の未確定分を取り消す" },
    ] as const;
    return <fieldset className="entry-plan">
      <legend>分割入店顧問料の支払先</legend>
      <div className="entry-plan-totals">
        <span>合計入店顧問料 <strong>{yen.format(plan.total)}</strong></span>
        <span>変更対象 <strong>{yen.format(sum(pending.map(key => plan.months[key].amount)))}</strong></span>
      </div>
      {pending.map(key => <div key={key} className="entry-plan-summary">
        <span>{monthLabel(key)}</span><span>{plan.months[key].introducerName}</span><strong>{yen.format(plan.months[key].amount)}</strong>
      </div>)}
      {options.map(({ action, label }) => <label className="check-row" key={action}>
        <input type="radio" name="entry-action" value={action} checked={draft.action === action} onChange={() => onDraft({ ...draft, action })} />{label}
      </label>)}
      {issue && <p className="compact-text" role="alert">{issue}</p>}
    </fieldset>;
  }
  return <fieldset className="entry-plan">
    <legend>入店顧問料</legend>
    <div className="entry-plan-modes">
      <label className="check-row"><input type="radio" name="entry-mode" value="single" checked={draft.mode === "single"} disabled={fixed}
        onChange={() => onDraft({ ...draft, mode: "single" })} />一括</label>
      <label className="check-row"><input type="radio" name="entry-mode" value="split" checked={draft.mode === "split"} disabled={fixed}
        onChange={() => onDraft({ ...draft, mode: "split" })} />分割</label>
    </div>
    {draft.mode === "single" && target?.entryAdvisoryEnabled && <Field label="入店顧問料">
      <MoneyInput showZero disabled={fixed} value={singleAmount ?? 0} onChange={onSingle} />
      {!fixed && <small>0円で保存すると、未確定の入店顧問料を取り消します。</small>}
    </Field>}
    {draft.mode === "single" && !target?.entryAdvisoryEnabled && <small>保存すると、分割入店顧問料を取り消します。</small>}
    {draft.mode === "split" && <>
      <div className="grid two">
        <Field label="合計入店顧問料">
          <input className="input money-input" type="text" inputMode="numeric" pattern="[0-9]+" required disabled={fixed}
            value={draft.total} onChange={e => onDraft({ ...draft, total: e.target.value })} />
        </Field>
        <Field label="分割発生月数">
          <select className="input" value={months.length} disabled={fixed} onChange={e => onDraft({ ...draft,
            amounts: Array.from({ length: Number(e.target.value) }, (_, index) => draft.amounts[index] ?? "") })}>
            {[2, 3, 4, 5, 6].map(count => <option value={count} key={count}>{count}カ月</option>)}
          </select>
        </Field>
      </div>
      <div className="entry-plan-months">
        {months.map((key, index) => {
          const row = plan?.months[key];
          const state = editor.states.find(state => state.month === key);
          const status = state?.status === "closed" ? "確定済み" : state?.status === "closing" ? "確定処理中" : editor.inactive(key) ? "取消済み" : "";
          return <label className="entry-plan-month" key={key}>
            <span>{index + 1}回目</span>
            <span>{monthLabel(key)}{row && row.introducerId !== target?.id && <small>　{row.introducerName}</small>}</span>
            <small>{status}</small>
            <input className="input money-input" type="text" inputMode="numeric" pattern="[0-9]+" required disabled={editor.isFixedMonth(key)}
              value={draft.amounts[index]} onChange={e => onDraft({ ...draft,
                amounts: draft.amounts.map((value, i) => i === index ? e.target.value : value) })} />
          </label>;
        })}
      </div>
      <div className="entry-plan-totals" aria-live="polite">
        <span>入力済み合計 <strong>{yen.format(entered)}</strong></span>
        <span>{diff < 0 ? "超過額" : "未配分金額"} <strong>{yen.format(Math.abs(diff))}</strong></span>
      </div>
    </>}
    {issue && <p className="compact-text" role="alert">{issue}</p>}
  </fieldset>;
}

export function installmentCancellation(cast: CastRecord, states: AccountingMonthState[], matches: (key: string) => boolean, payees?: IntroducerRecord[]) {
  const plan = cast.entryInstallments;
  if (!plan) return "";
  const active = plan.order.filter(key => !plan.months[key].cancelled);
  const pending = active.filter(key => !isLocked(states, key) && (!payees || payees.some(person => person.id === plan.months[key].introducerId)));
  const cancelled = pending.filter(matches);
  if (!cancelled.length) return "";
  const amount = (keys: string[]) => yen.format(sum(keys.map(key => plan.months[key].amount)));
  return [
    `${cast.name}　入店顧問料合計 ${yen.format(plan.total)}`,
    `確定済み ${amount(active.filter(key => isLocked(states, key)))}　未確定 ${amount(pending)}`,
    ...cancelled.map(key => `・${monthLabel(key)}　${plan.months[key].introducerName}　${yen.format(plan.months[key].amount)}`),
    `取消合計 ${amount(cancelled)}`,
  ].join("\n");
}
