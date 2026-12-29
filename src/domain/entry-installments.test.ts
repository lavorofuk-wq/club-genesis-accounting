import { describe, expect, it } from "vitest";
import type { CastRecord, IntroducerRecord } from "./gms";
import { assertEntryInstallments, installmentMonths, castsForIntroducerDeletion, resolveEntryPlan,
  setDepartureOnPlan, validPaymentAdvisories, type EntryPlanChange } from "./entry-installments";

const payee: IntroducerRecord = { id: "old", name: "紹介者A", feeType: "none", entryAdvisoryEnabled: true,
  attendanceAdvisoryEnabled: true, note: "", createdAt: "", updatedAt: "" };
const input: EntryPlanChange = {
  before: null, hiredMonth: "2026-12", selectedMonth: "2026-12", introducer: payee, changingIntroducer: false,
  states: {}, edit: { mode: "split", total: 100000, amounts: [30000, 0, 70000] },
};
const original = resolveEntryPlan(input)!;
const before: CastRecord = { id: "cast", name: "花", status: "active", legalName: "花", hiredAt: "2026-12-01",
  hourlyRates: {}, note: "", createdAt: "", updatedAt: "", entryInstallments: original, introducerId: payee.id };
const newPayee = { ...payee, id: "new", name: "紹介者B" };
const change: EntryPlanChange = { ...input, before, changingIntroducer: true, selectedMonth: "2027-01", introducer: newPayee };

describe("分割入店顧問料", () => {
  it("紹介者削除の警告には月度での変更前後の支払先と予約済みの将来月を含め、過去だけの指定は除く", () => {
    const terms = { ...newPayee, attendanceAdvisoryFee: 0, entryAdvisoryFee: 0 };
    const cast = { ...before, monthlyIntroducers: { "2027-01": terms, "2027-03": false as const } };
    const list = (month: string) => castsForIntroducerDeletion([cast], newPayee.id, month);
    expect(list("2026-12")).toEqual([cast]);
    expect(list("2027-01")).toEqual([cast]);
    expect(list("2027-02")).toEqual([cast]);
    expect(list("2027-03")).toEqual([]);
    expect(castsForIntroducerDeletion([cast], "old", "2027-02")).toEqual([cast]);
    expect(castsForIntroducerDeletion([{ ...cast, entryCancelledAt: "2026-12-20" }], "old", "2027-01")).toEqual([]);
    expect(castsForIntroducerDeletion([{ ...cast, entryInstallments: undefined }], "new", "2027-02")).toHaveLength(1);
    expect(castsForIntroducerDeletion([{ ...cast, introducerId: "new", monthlyIntroducers: {
      "2027-01": terms, "2027-03": terms,
    } }], "new", "2027-02")).toHaveLength(1);
  });

  it("採用月から連続した最大6カ月を年越しで作成し、月0円と1円を許可する", () => {
    expect(installmentMonths("2026-11", 6)).toEqual(["2026-11","2026-12","2027-01","2027-02","2027-03","2027-04"]);
    expect(resolveEntryPlan({ ...input, edit: { mode: "split", total: 1, amounts: [0, 1] } })?.total).toBe(1);
    expect(installmentMonths("2026-13", 2)).toEqual([]);
    expect(installmentMonths("9999-12", 2)).toEqual([]);
  });
  it.each([[0,[0,0]], [1,[1]], [1,[1,0,0,0,0,0,0]], [1,[1.5,-0.5]], [1,[2,-1]], [2,[0,1]],
    [1,[1,NaN]], [1,[0.5,0.5]], [0.5,[0,0.5]]] as [number, number[]][])("不正な配分を拒否する %s 円 %j", (total, amounts) => {
    expect(() => resolveEntryPlan({ ...input, edit: { mode: "split", total, amounts } })).toThrow();
  });
  it("順序違い・未入力・支払先不明のデータを拒否する", () => {
    expect(() => assertEntryInstallments({ ...original, order: [...original.order].reverse() }, input.hiredMonth)).toThrow();
    expect(() => resolveEntryPlan({ ...input, edit: { mode: "split", total: 1, amounts: [1, undefined!] } })).toThrow();
    expect(() => resolveEntryPlan({ ...input, introducer: null })).toThrow();
    expect(() => resolveEntryPlan({ ...input, before, hiredMonth: "2026-11" })).toThrow("採用月");
  });
  it.each(["closed","closing"] as const)("%s の月を固定し、全月解除で金額・回数の変更を許可する", status => {
    const amend = { ...input, before, states: { "2026-12": { status } } };
    const edit = { mode: "split" as const, total: 100000, amounts: [30000, 33333, 36667] };
    expect(resolveEntryPlan({ ...amend, edit })?.months["2027-01"].amount).toBe(33333);
    expect(() => resolveEntryPlan({ ...amend, edit: { ...edit, amounts: [30001, 33332, 36667] } })).toThrow("確定");
    const shorter = { ...edit, total: 80000, amounts: [30000, 50000] };
    expect(() => resolveEntryPlan({ ...amend, edit: shorter })).toThrow();
    const states = { "2026-12": { status: "open" as const, currentSnapshotRevision: 1 } };
    expect(resolveEntryPlan({ ...amend, states, edit: shorter })?.total).toBe(80000);
    expect(resolveEntryPlan({ ...amend, states, edit: { mode: "single" } })).toBeUndefined();
  });
  it("変更月から継続・取消・引継ぎを選択する。変更先に顧問料がなければ転送不可", () => {
    expect(() => resolveEntryPlan(change)).toThrow("処理方法");
    const transfer = { mode: "split" as const, action: "transfer" as const };
    const moved = resolveEntryPlan({ ...change, edit: transfer })!;
    expect(moved.order.map(key => moved.months[key].introducerId)).toEqual(["old", "new", "new"]);
    expect(() => resolveEntryPlan({ ...change, introducer: null, edit: transfer })).toThrow();
    const disabled = { ...newPayee, entryAdvisoryEnabled: false };
    expect(() => resolveEntryPlan({ ...change, introducer: disabled, edit: transfer })).toThrow();
    expect(resolveEntryPlan({ ...change, introducer: disabled, edit: { mode: "split", action: "keep" } })).toEqual(original);
    const cancelled = resolveEntryPlan({ ...change, introducer: null, edit: { mode: "split", action: "cancel" } })!;
    expect(cancelled.months["2026-12"].cancelled).toBeUndefined();
    expect(cancelled.months["2027-01"].cancelled).toBe("manual");
    expect(setDepartureOnPlan(cancelled, undefined, {})).toEqual(cancelled);
    expect(() => resolveEntryPlan({ ...input, before: { ...before, entryInstallments: cancelled }, edit: { mode: "single" } })).toThrow();
    expect(castsForIntroducerDeletion([{ ...before, introducerId: "new" }], "old", "2027-01")).toHaveLength(1);
  });
  it("退店月は計上し、退店取消では未確定回のみ復活、削除済み支払先は再配分しない", () => {
    const stopped = setDepartureOnPlan(original, "2026-12", {});
    const states = { "2027-01": { status: "closed" as const } };
    expect(() => setDepartureOnPlan(original, "2026-12", states)).toThrow("確定");
    const restored = setDepartureOnPlan(stopped, undefined, states);
    expect(restored.order.map(key => restored.months[key].cancelled)).toEqual([undefined,"departed",undefined]);
    expect(() => resolveEntryPlan({ ...input, before, payees: new Set(), edit: { mode: "split", amounts: [0,0,100000] } })).toThrow();
  });
  it("新しい確定明細の回数・残り・報酬の不整合を拒否し、旧明細を受け入れる", () => {
    expect(validPaymentAdvisories({ entryAdvisory: 10000 })).toBe(true);
    const row = { entryAdvisory: 1, entryAdvisoryEnabled: true, entryInstallment: { total: 1, index: 2, count: 2, remaining: 0 } };
    expect(validPaymentAdvisories(row)).toBe(true);
    expect(validPaymentAdvisories({ ...row, entryInstallment: { ...row.entryInstallment, remaining: 1 } })).toBe(false);
    expect(validPaymentAdvisories({ ...row, feeType: "none", salesFee: 2000 })).toBe(false);
  });
});
