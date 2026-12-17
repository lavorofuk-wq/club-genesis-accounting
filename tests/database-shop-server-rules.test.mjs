import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { shopServiceRole, withoutShopServerRules } from "./shop-server-rules-baseline-helper.mjs";

const rules = JSON.parse(await readFile(new URL("../database.rules.json", import.meta.url), "utf8")).rules;
const previous = withoutShopServerRules(rules);
const w = rules.$workspace;
const workspaces = ["accounting-dev", "accounting"];

class Snapshot {
  constructor(value) { this.value = value ?? null; }
  child(path) { return new Snapshot(String(path).split("/").reduce((value, key) => value?.[key], this.value)); }
  exists() { return this.value !== null; }
  val() { return this.value; }
  isString() { return typeof this.value === "string"; }
  isNumber() { return typeof this.value === "number"; }
  hasChildren(keys = []) { return !!this.value && typeof this.value === "object" && keys.every(key => this.child(key).exists()); }
}

function allows(expression, role, workspace, before = null, after = null, targetUid = "another_user") {
  if (typeof expression === "boolean") return expression;
  const evaluate = new Function("root", "data", "newData", "auth", "$workspace", "$uid", "$id", "$month", "$date",
    "$key", "$personId", "$revision", "$operationId", "$castId", "$introducerId", "now", "query",
    "return Boolean(" + expression.replaceAll(".matches(", ".match(").replaceAll(".beginsWith(", ".startsWith(") + ");");
  return evaluate(new Snapshot({ users: { me: { role } } }), new Snapshot(before), new Snapshot(after),
    role === null ? null : { uid: "me" }, workspace, targetUid, "person", "2026-09", "2026-09-02", "key", "person",
    "version", "operation", "cast", "introducer", 1800000000000, { orderByChild: "kind", equalTo: "transport" });
}

function* eachAccess(node, old, path = "") {
  for (const [key, value] of Object.entries(node)) {
    if (key === ".read" || key === ".write") yield { path, key, rule: value, old: old[key] };
    else if (value && typeof value === "object" && !Array.isArray(value)) yield* eachAccess(value, old[key], path + "/" + key);
  }
}

test("店舗の直接アクセスは自分の利用者情報の読取だけ。サーバーは他人のロールのみ取得可能", () => {
  const user = rules.users.$uid;
  assert.equal(rules[".read"], false);
  assert.equal(rules[".write"], false);
  assert.deepEqual(Object.keys(rules.users), ["$uid"]);
  assert.deepEqual(Object.keys(user.role), [".read"]);
  for (const role of ["shop", "op", "accounting", "shopServerDev", "shopServerMain", null]) {
    assert.equal(allows(user[".read"], role, null, null, null, "me"), role !== null);
    assert.equal(allows(user[".read"], role), false);
    assert.equal(allows(user[".write"], role), false);
    assert.equal(allows(user.role[".read"], role), role === "shopServerDev" || role === "shopServerMain");
  }
});

for (const workspace of workspaces) {
  const service = shopServiceRole(workspace);
  const other = shopServiceRole(workspaces.find(key => key !== workspace));

  test(workspace + " 店舗本人・環境違い・権限なしの全DBパスを拒否し、OPと経理の読取を維持", () => {
    for (const { path, key, rule, old } of eachAccess(w, previous.$workspace)) {
      const label = path + "/" + key;
      assert.doesNotMatch(String(rule), /child\(auth\.uid\)\.child\('role'\)\.val\(\) [!=]== 'shop'/, label);
      for (const role of ["shop", other, "unknown", null]) {
        assert.equal(allows(rule, role, workspace), false, label + " " + role);
      }
      if (key === ".read") {
        for (const role of ["op", "accounting"]) {
          assert.equal(allows(rule, role, workspace), allows(old, role, workspace), label + " " + role);
        }
      } else if (!/^\/(casts|staff|posSubmissionClaims|history|beautyMonths|transportMonths|cashManagementLock|cashRevisions|config\/transportSettings)(\/|$)/.test(path)) {
        assert.doesNotMatch(String(rule), /shopServer/, label);
      }
    }
    for (const path of ["casts", "staff", "drivers", "introducers", "liquorCosts", "history", "cashRevisions",
      "transportMonths", "accountingMonthStates", "accountingAdjustments", "accountingMonthSnapshots"]) {
      assert.equal(allows(w[path][".read"], service, workspace), true, path);
    }
    assert.equal(allows(w.accountingFinalizeLock[".read"], service, workspace), false);
  });

  test(workspace + " サーバーの現金ロック取得・解除は送信だけ。OP・経理の既存操作は維持", () => {
    const rule = w.cashManagementLock[".write"];
    for (const operation of ["submit", "delete", "approve", "removeTrialDay", "cancelCastConversion"]) {
      const lock = { operation, owner: "me", expiresAt: 1800000120000 };
      for (const [before, after] of [[null, lock], [lock, null]]) {
        for (const role of ["shop", other, service, "op", "accounting"]) {
          const expected = role === service ? operation === "submit" : role === "op"
            || (role === "accounting" && !["submit", "delete"].includes(operation));
          assert.equal(allows(rule, role, workspace, before, after), expected, operation + " " + role);
        }
      }
    }
  });

  for (const kind of ["casts", "staff"]) {
    test(workspace + " " + kind + " 店舗サーバーは新規体入・再体入の追加に限定", () => {
      const rule = w[kind].$id[".write"];
      const trial = { name: "対象者", status: "trial", trialDate: "2026-09-02", trialMonthKey: "2026-09",
        trialHourlyRate: 1800, createdAt: "a", updatedAt: "b", note: "", ...(kind === "casts" && { legalName: "本人" }) };
      const repeat = { ...trial, previousUpdatedAt: "b", updatedAt: "c", trialDailyRates: { "2026-09-05": 2200 } };
      for (const [role, allowed] of [["shop", false], [other, false], [service, true], ["op", true], ["accounting", true]]) {
        assert.equal(allows(rule, role, workspace, null, trial), allowed, role);
        assert.equal(allows(rule, role, workspace, trial, repeat), allowed, role);
      }
      assert.equal(allows(rule, service, workspace, null, { ...trial, status: "active", hiredAt: trial.trialDate }), false);
      assert.equal(allows(rule, service, workspace, null, repeat), false);
      assert.equal(allows(rule, service, workspace, trial, null), false);
      assert.equal(allows(rule, service, workspace, trial, { ...trial, updatedAt: "c", previousUpdatedAt: "b" }), false);
      if (kind === "casts") {
        // RTDBのオブジェクトは同じ内容でも参照比較できない。未変更の紹介者を持つ再体入を許可する。
        const intro = { id: "intro", name: "既存", feeType: "gross10", attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
          attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false };
        const assigned = { ...trial, monthlyIntroducers: { "2026-09": intro } };
        const unchanged = { ...repeat, monthlyIntroducers: structuredClone(assigned.monthlyIntroducers) };
        assert.equal(allows(rule, service, workspace, assigned, unchanged), true);
        assert.equal(allows(rule, service, workspace, assigned, repeat), false);
        for (const key of Object.keys(intro)) {
          const altered = structuredClone(unchanged);
          delete altered.monthlyIntroducers["2026-09"][key];
          assert.equal(allows(rule, service, workspace, assigned, altered), false, key);
        }
      }
      for (const change of [{ name: "別の人" }, { trialHourlyRate: 2100 }, { note: "変更" }, { status: "active" },
        { trialMonthKey: "2026-10" }, { deletedAt: "c" }, { conversionLock: { owner: "me" } },
        ...(kind === "casts" ? [{ legalName: "別人" }, { introducerId: "another" }, { entryAdvisoryFee: 100 }] : [])]) {
        assert.equal(allows(rule, service, workspace, trial, { ...repeat, ...change }), false, JSON.stringify(change));
      }
    });
  }
}
