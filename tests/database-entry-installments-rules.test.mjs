import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { withEntryInstallmentRules, withoutEntryInstallmentRules } from "./entry-installments-rules-helper.mjs";

const rules = JSON.parse(await readFile(new URL("../database.rules.json", import.meta.url), "utf8")).rules;
const w = rules.$workspace;
const dev = "accounting-dev";
const live = "accounting";
const feeTypes = ["sales10", "netSales10", "gross10", "higherSalesGross10", "higherNetSalesGross10"];

class Snapshot {
  constructor(tree, path = []) { this.tree = tree; this.path = path; }
  child(k) { return new Snapshot(this.tree, [...this.path, ...String(k).split("/")]); }
  parent() { return new Snapshot(this.tree, this.path.slice(0, -1)); }
  val() { return this.path.reduce((value, k) => value?.[k], this.tree) ?? null; }
  exists() { return this.val() !== null; }
  isNumber() { return typeof this.val() === "number" && Number.isFinite(this.val()); }
  isString() { return typeof this.val() === "string"; }
  isBoolean() { return typeof this.val() === "boolean"; }
  hasChildren(keys = []) {
    const x = this.val();
    return x && typeof x === "object" && Object.keys(x).length > 0 && keys.every(k => this.child(k).exists());
  }
}
function validate(node, data, newData, params = {}) {
  if (!newData.exists()) return true;
  const args = { $workspace: dev, $id: "c", $castId: "c", $index: "0", $month: "2026-12",
    root: new Snapshot(data.tree), auth: { uid: "op" }, now: 100, ...params, data, newData };
  const expression = node[".validate"].replaceAll(".matches(", ".match(").replaceAll(".beginsWith(", ".startsWith(");
  return Function(...Object.keys(args), "return Boolean(" + expression + ")")(...Object.values(args));
}
const row = amount => ({ amount, introducerId: "i", introducerName: "テスト", feeType: "none" });
const makePlan = (order = ["2026-12", "2027-01", "2027-02"]) => ({
  total: 100000, order, months: Object.fromEntries(order.map((m, i) => [m, row(i === 1 ? 100000 : 0)])),
});
const master = { name: "テスト", createdAt: "a", updatedAt: "b", feeType: "none", entryAdvisoryEnabled: true };
const active = { name: "試験", legalName: "試験", status: "active", hiredAt: "2026-12-01", hourlyRates: { "2026-12": 5000 },
  entryAdvisoryFee: 0, createdAt: "a", updatedAt: "b" };
function validPlan(plan, options = {}) {
  const result = validatePlan(dev, plan, options);
  assert.equal(validatePlan(live, plan, options), result, "本番と開発で分割プランの判定が異なります");
  return result;
}
function validatePlan($workspace, plan, { before, states, masters = { i: master, other: master }, cast, locks, commits }) {
  const work = { introducers: masters, accountingMonthStates: states, introducerDeletionLocks: locks, introducerDeletionCommits: commits };
  const snap = c => new Snapshot({ [$workspace]: { ...work, casts: { c } } }).child($workspace + "/casts/c");
  const data = snap(before && { ...active, entryInstallments: before });
  const next = snap({ ...active, entryInstallments: plan, ...(before && { updatedAt: "c", previousUpdatedAt: "b" }), ...cast });
  if (!validate(w.casts.$id, data, next, { $workspace })) return false;
  if (!plan) return true;
  const rules = w.casts.$id.entryInstallments;
  const old = data.child("entryInstallments");
  const fresh = next.child("entryInstallments");
  if (!validate(rules, old, fresh, { $workspace })) return false;
  for (const key of Object.keys(plan)) {
    if (!rules[key] && !validate(rules.$other, old.child(key), fresh.child(key), { $workspace })) return false;
  }
  for (const $slot of Object.keys(plan.order)) {
    const path = "order/" + $slot;
    if (!validate(rules.order.$slot, old.child(path), fresh.child(path), { $workspace, $slot })) return false;
  }
  for (const [$month, record] of Object.entries(plan.months)) {
    const path = "months/" + $month;
    if (!validate(rules.months.$month, old.child(path), fresh.child(path), { $workspace, $month })) return false;
    for (const $field of Object.keys(record)) {
      const field = path + "/" + $field;
      if (!validate(rules.months.$month.$field, old.child(field), fresh.child(field), { $workspace, $field })) return false;
    }
  }
  return true;
}

test("開発と本番で紹介料発生なしを紹介者・月別条件・一括イベントに許可する", () => {
  const original = withoutEntryInstallmentRules(rules);
  assert.deepEqual(withEntryInstallmentRules(original), rules);
  const event = { id: "c", castId: "c", castName: "試験", month: "2026-12", hiredAt: "2026-12-05", amount: 0,
    introducerId: "i", introducerName: "テスト", createdAt: "a", updatedAt: "a", createdBy: "op", updatedBy: "op" };
  for (const $workspace of [live, dev, "other"]) {
    for (const feeType of [...feeTypes, "none", "invalid"]) {
      const ok = feeTypes.includes(feeType) || ([dev, live].includes($workspace) && feeType === "none");
      const check = (node, value) => assert.equal(validate(node, new Snapshot(null), new Snapshot(value), { $workspace }), ok);
      check(w.introducers.$id, { ...master, feeType });
      check(w.casts.$id.monthlyIntroducers.$month.feeType, feeType);
      check(w.introducerEntryEvents.$month.$castId, { ...event, feeType });
    }
  }
});

test("採用月から連続2〜6カ月、年越し、月額0円、1円単位の総額一致を検証する", () => {
  const months = ["2026-12", "2027-01", "2027-02", "2027-03", "2027-04", "2027-05", "2027-06"];
  for (let n = 1; n <= 7; n++) {
    assert.equal(validPlan(makePlan(months.slice(0, n))), n >= 2 && n <= 6);
  }
  for (const year of [2029, 2099, 2999]) {
    const date = year + "-12";
    assert.ok(validPlan(makePlan([date, year + 1 + "-01"]), { cast: { hiredAt: date + "-31" } }));
  }
  const bad = change => {
    const plan = makePlan();
    change(plan);
    assert.equal(validPlan(plan), false);
  };
  bad(p => { p.total--; });
  bad(p => { p.total = p.months["2027-01"].amount = 0; });
  bad(p => { p.months["2027-01"].amount--; p.months["2026-12"].amount = p.months["2027-02"].amount = 0.5; });
  bad(p => { p.months["2027-01"].amount++; p.months["2026-12"].amount--; });
  bad(p => { p.months["2027-03"] = row(0); });
  bad(p => { p.months["2026-12"].extra = true; });
  bad(p => { delete p.months["2027-02"]; });
  bad(p => { p.months["2027-01"].feeType = "unknown"; });
  bad(p => { p.months["2027-01"].cancelled = true; });
  bad(p => { p.order[2] = "2027-03"; });
  bad(p => { p.extra = true; });
  assert.equal(validPlan(makePlan(["2026-12", "2027-02"])), false);
  assert.equal(validPlan(makePlan(["2026-11", "2026-12"])), false);
  assert.equal(validPlan(makePlan(), { cast: { entryAdvisoryFee: 10000 } }), false);
  assert.equal(validPlan(makePlan(), { cast: { status: "trial" } }), false);
});

test("確定中・確定済みの月、総額、月数、同時編集を保護し、再開月は再配分できる", () => {
  const before = makePlan();
  const shifted = makePlan();
  shifted.months["2027-01"].amount--;
  shifted.months["2027-02"].amount++;
  for (const status of ["finalizing", "finalized"]) {
    const options = { before, states: { "2026-12": { status } } };
    assert.ok(validPlan(shifted, options));
    assert.equal(validPlan(undefined, options), false);
    assert.equal(validPlan(makePlan(["2026-12", "2027-01"]), options), false);
    const changed = makePlan();
    changed.total = changed.months["2027-01"].amount = 1;
    assert.equal(validPlan(changed, options), false);
    for (const patch of [{ cancelled: "manual" }, { introducerId: "other" }, { introducerName: "変更" }, { feeType: "sales10" }]) {
      const altered = makePlan();
      Object.assign(altered.months["2026-12"], patch);
      assert.equal(validPlan(altered, options), false);
    }
    assert.equal(validPlan(shifted, { before, states: { "2027-01": { status } } }), false);
    assert.equal(validPlan(before, { states: options.states }), false);
  }
  const reopened = { before, states: { "2026-12": { status: "open", currentSnapshotRevision: 1 } } };
  assert.ok(validPlan(undefined, reopened));
  assert.ok(validPlan(makePlan(["2026-12", "2027-01"]), reopened));
  assert.ok(validPlan(before, { before, cast: { hiredAt: "2026-12-31" } }));
  assert.equal(validPlan(undefined, { before, cast: { hiredAt: "2027-01-01" } }), false);
  assert.equal(validPlan(shifted, { before, cast: { previousUpdatedAt: "stale" } }), false);
});

test("無効・削除済みの紹介者に分割を新設せず、削除済みの金額と支払先を守る", () => {
  const before = makePlan();
  const disabled = { i: { ...master, entryAdvisoryEnabled: false } };
  assert.equal(validPlan(before, { masters: disabled }), false);
  assert.ok(validPlan(before, { before, masters: disabled }));
  assert.equal(validPlan(before, { locks: { i: { expiresAt: 200 } } }), false);
  const next = makePlan();
  next.months["2027-01"].introducerId = "other";
  assert.ok(validPlan(next, { before }));
  const noMaster = { before, masters: { other: master } };
  assert.ok(validPlan(before, noMaster));
  assert.equal(validPlan(undefined, noMaster), false);
  assert.equal(validPlan(next, noMaster), false);
  assert.equal(validPlan(next, { before, commits: { i: { token: "deleted" } } }), false);
  next.months["2027-01"].amount--;
  next.months["2027-02"].amount++;
  next.months["2027-01"].introducerId = "i";
  assert.equal(validPlan(next, noMaster), false);
  const cancelled = makePlan();
  cancelled.months["2027-01"].cancelled = "manual";
  assert.ok(validPlan(cancelled, { before }));
  assert.equal(validPlan(before, { before: cancelled }), false);
  assert.equal(validPlan(undefined, { before: cancelled }), false);
  assert.equal(validPlan(makePlan(["2026-12", "2027-01"]), { before: cancelled }), false);
  assert.equal(validPlan({ ...cancelled, total: 100001, months: { ...cancelled.months, "2026-12": row(1) } }, { before: cancelled }), false);
});

test("紹介者の月次確定行は歩合なしでも有効な顧問料を保持し、無効な分割内訳を拒否する", () => {
  const node = w.accountingMonthSnapshots.$month.$revision.introducerPayments.$index;
  const row = { id: "i-c", introducer: "テスト", cast: "試験", feeType: "none", adopted: "紹介料発生なし",
    honShimeiLiquorCost: 0, salesBase: 50000, salesFee: 0, grossBase: 30000, grossFee: 0, attendanceAdvisory: 4000,
    entryAdvisory: 30000, advisory: 34000, total: 34000, attendanceAdvisoryEnabled: true, entryAdvisoryEnabled: true,
    entryInstallment: { total: 100000, remaining: 70000, index: 1, count: 3 } };
  function permits(patch) {
    const empty = new Snapshot(null);
    const snap = new Snapshot({ ...row, ...patch });
    const detail = snap.child("entryInstallment");
    const check = $workspace => validate(node, empty, snap, { $workspace }) && validate(node.entryInstallment, empty, detail, { $workspace })
      && Object.keys(detail.val() ?? {}).every($field =>
        validate(node.entryInstallment.$field, empty, detail.child($field), { $workspace, $field }));
    const result = check(dev);
    assert.equal(check(live), result, "本番と開発で月次確定行の判定が異なります");
    return result;
  }
  assert.ok(permits({}));
  assert.ok(permits({ adopted: "入店顧問料のみ" }));
  assert.ok(permits({ feeType: "sales10", adopted: "売上10%", entryInstallment: undefined,
    entryAdvisoryEnabled: undefined, attendanceAdvisoryEnabled: undefined }));
  for (const patch of [{ total: 34500 }, { advisory: 0 }, { grossFee: 500 }, { salesFee: 1000 },
    { attendanceAdvisoryEnabled: false }, { entryAdvisoryEnabled: false }, { adopted: "売上10%" }]) {
    assert.equal(permits(patch), false);
  }
  for (const patch of [{ count: 1 }, { count: 7 }, { index: 0 }, { index: 3 }, { remaining: -1 },
    { remaining: 70001 }, { remaining: 1.5 }, { total: 0 }, { extra: "invalid" }]) {
    assert.equal(permits({ entryInstallment: { ...row.entryInstallment, ...patch } }), false);
  }
});
