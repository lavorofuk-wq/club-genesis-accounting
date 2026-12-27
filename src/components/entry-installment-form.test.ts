import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { EntryInstallments } from "@/domain/entry-installments";
import type { CastRecord, IntroducerRecord } from "@/domain/gms";
import type { AccountingMonthState } from "@/domain/month-accounting";
import { EntryInstallmentForm, entryEditor, installmentCancellation, type EntryDraft } from "./entry-installment-form";

const target: IntroducerRecord = {
  id: "intro", name: "紹介者A", feeType: "none", attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: true,
  note: "", createdAt: "", updatedAt: "",
};
const months = ["2026-12", "2027-01", "2027-02"];
const plan: EntryInstallments = {
  total: 100000, order: months,
  months: Object.fromEntries(months.map((key, index) => [key, {
    introducerId: target.id, introducerName: target.name, feeType: target.feeType, amount: [30000, 0, 70000][index],
  }])),
};
const draft: EntryDraft = { mode: "split", amounts: ["30000", "0", "70000"], total: "100000" };
const state: AccountingMonthState = {
  month: months[0], status: "closed", revision: 1, currentSnapshotRevision: 1, updatedAt: "", updatedBy: "",
};
const edit = (updates: Partial<Parameters<typeof entryEditor>[0]> = {}) => entryEditor({
  draft, hireMonth: months[0], month: months[0], states: [], target, changed: false, originalId: target.id, ...updates,
});
const render = (editor: ReturnType<typeof edit>) => renderToStaticMarkup(createElement(EntryInstallmentForm, {
  editor, onDraft() {}, onSingle() {},
}));

describe("キャスト編集の入店顧問料", () => {
  it("一括を初期値とし、分割を選ぶと入店月から年をまたいだ支払月と配分額を表示する", () => {
    expect(edit({ draft: null }).draft.mode).toBe("single");
    const editor = edit();
    expect(editor.issue).toBe("");
    expect(editor.months).toEqual(months);
    expect(editor.edit).toEqual({ mode: "split", total: 100000, amounts: [30000, 0, 70000] });
    expect(render(editor)).toMatch(/2026年12月度.*2027年1月度.*2027年2月度.*入力済み合計.*￥100,000.*未配分金額.*￥0/);
    expect(edit({ draft: { ...draft, amounts: ["1", "1", "1", "1", "1", "99995"] } }).months.at(-1)).toBe("2027-05");
    expect(edit({ draft: { ...draft, amounts: ["1", "99999"] } }).edit?.amounts).toEqual([1, 99999]);
  });

  it.each([
    ["", "合計と各月の金額"], ["1.5", "整数"], ["-1", "整数"], ["  ", "整数"], ["1e3", "整数"],
    ["1", "超過"], ["10000000000000000000", "整数"],
  ])("0円の月と不正な入力「%s」を区別する", (value, issue) => {
    const editor = edit({ draft: { ...draft, amounts: ["30000", value, "70000"] } });
    expect(editor.issue).toContain(issue);
    expect(editor.edit).toBeUndefined();
  });

  it("未配分額と期間の不備を保存前に表示する", () => {
    expect(edit({ draft: { ...draft, total: "0", amounts: ["0", "0"] } }).issue).toContain("1円以上");
    expect(edit({ draft: { ...draft, amounts: ["30000", "0", "69999"] } }).issue).toContain("￥1 不足");
    for (const count of [1, 7]) expect(edit({ draft: { ...draft, amounts: Array(count).fill("0") } }).issue).toContain("2〜6カ月");
  });

  it("確定済み・取消済みの金額と期間を保護し、残りの月だけを再配分できる", () => {
    const options = { plan, states: [state], month: months[1] };
    const amounts = ["30000", "1", "69999"];
    const editor = edit({ ...options, draft: { ...draft, amounts } });
    expect(editor.fixed).toBe(true);
    expect(editor.isFixedMonth(months[0])).toBe(true);
    expect(editor.isFixedMonth(months[1])).toBe(false);
    expect(editor.edit?.amounts).toEqual([30000, 1, 69999]);
    expect(edit({ ...options, draft: { ...draft, amounts: ["30001", "0", "69999"] } }).issue).toContain("確定済み");
    expect(edit({ ...options, draft: { ...draft, amounts: ["30000", "70000"] } }).issue).toContain("月数");
    expect(edit({ plan, states: [state], draft: { ...draft, mode: "single" } }).issue).toContain("一括");
    const cancelled = structuredClone(plan);
    cancelled.months[months[1]].cancelled = "manual";
    expect(edit({ plan: cancelled, draft: { ...draft, amounts } }).issue).toContain("取消済み");
    expect(edit({ plan, draft: null }).edit).toBeUndefined();
    const reopened: AccountingMonthState[] = [{ ...state, status: "open" }];
    expect(edit({ plan, states: reopened, draft: { ...draft, mode: "single" } }).edit).toEqual({ mode: "single" });
    expect(edit({ plan, states: reopened, draft: { ...draft, total: "1", amounts: ["1", "0"] } }).edit?.amounts).toEqual([1, 0]);
  });

  it("支払先を変更する場合は変更月以降の未確定分のみを表示し、扱いを必ず選択させる", () => {
    const options = { plan, month: months[1], changed: true, target: { ...target, id: "b", name: "紹介者B" } };
    const editor = edit(options);
    expect(editor.issue).toContain("選択");
    expect(editor.pending).toEqual(months.slice(1));
    expect(render(editor)).toContain("紹介者Bへ引き継ぐ");
    expect(render(editor)).not.toContain("2026年12月度");
    for (const action of ["keep", "cancel", "transfer"] as const) {
      expect(edit({ ...options, draft: { ...draft, action } }).edit).toEqual({ mode: "split", action });
    }
    expect(render(edit({ ...options, target: undefined }))).not.toContain("引き継ぐ");
    expect(render(edit({ ...options, target: { ...options.target, entryAdvisoryEnabled: false } }))).not.toContain("引き継ぐ");
    expect(edit({ ...options, payees: [options.target] }).pending).toEqual([]);
  });

  it("退店・紹介者削除の確認には取消対象月と金額を列挙し、確定済みを除外する", () => {
    const cast = { name: "花子", entryInstallments: plan } as CastRecord;
    const message = installmentCancellation(cast, [state], () => true);
    expect(message).toContain("確定済み ￥30,000　未確定 ￥70,000");
    expect(message).not.toContain("2026年12月度");
    expect(message).toContain("2027年1月度　紹介者A　￥0");
    expect(message).toContain("取消合計 ￥70,000");
    expect(installmentCancellation(cast, [], key => key > months[2])).toBe("");
  });
});
