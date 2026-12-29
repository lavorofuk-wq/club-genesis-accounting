import assert from "node:assert/strict";

// 制約を共通化してルール生成と既存保護式の差分検査に使う。
// 開発・本番の対象パスだけを検証し、既存の読取・書込権限は変更しない。
const workspaces = "($workspace === 'accounting-dev' || $workspace === 'accounting')";
const both = (expr) => "(($workspace !== 'accounting-dev' && $workspace !== 'accounting') || (" + expr + "))";
const check = (expr) => ({ ".validate": both(expr) });
const all = (conditions) => "(" + conditions.join(" && ") + ")";
const any = (conditions) => "(" + conditions.join(" || ") + ")";
const slots = Array.from({length: 6}, (_, i) => i);
const integer = (field) => field + ".isNumber() && " + field + ".val() >= 0 && " + field + ".val() <= 9007199254740991 && " + field + ".val() % 1 === 0";
const opened = (key) => {
  const state = "root.child($workspace).child('accountingMonthStates').child(" + key + ")";
  return "(!" + state + ".exists() || " + state + ".child('status').val() === 'open')";
};
const monthAt = (prefix, i) => prefix + ".child('order/" + i + "')";
const beforePlan = "data.child('entryInstallments')";
const afterPlan = "newData.child('entryInstallments')";
const unchanged = (key) => "newData.child('" + key + "').val() === data.child('" + key + "').val()";

// .validate は削除される子では走らない。親で確定済み月の順序・総額・プラン自体を保護。
const allOpen = all(slots.map(i => {
  const old = monthAt(beforePlan, i);
  return "(!" + old + ".exists() || " + opened(old + ".val()") + ")";
}));
const noCancellation = all(slots.map(i => {
  const old = monthAt(beforePlan, i);
  const record = beforePlan + ".child('months').child(" + old + ".val())";
  const id = record + ".child('introducerId').val()";
  return "(!" + old + ".exists() || " + all([
    "!" + record + ".child('cancelled').exists()",
    "root.child($workspace).child('introducers').child(" + id + ").exists()",
    "!root.child($workspace).child('introducerDeletionCommits').child(" + id + ").exists()",
  ]) + ")";
}));
const sameStructure = all([
  unchanged("entryInstallments/total"),
  ...slots.map(i => unchanged("entryInstallments/order/" + i)),
]);
const castGuard = both(any([
  "(!" + beforePlan + ".exists() && !" + afterPlan + ".exists())",
  all([
    "(!data.exists() || (newData.child('updatedAt').val() !== data.child('updatedAt').val() && newData.child('previousUpdatedAt').val() === data.child('updatedAt').val()))",
    "((" + sameStructure + " && !newData.child('entryCancelledAt').exists()) || (" + allOpen + " && (" + sameStructure + " || " + noCancellation + ")))",
    "(!" + beforePlan + ".exists() || newData.child('hiredAt').val().beginsWith(" + monthAt(beforePlan, 0) + ".val() + '-'))",
    "(!" + afterPlan + ".exists() || ((newData.child('status').val() === 'active' || newData.child('status').val() === 'departed') && (!newData.child('entryAdvisoryFee').exists() || newData.child('entryAdvisoryFee').val() === 0) && newData.child('hiredAt').val().beginsWith(" + monthAt(afterPlan, 0) + ".val() + '-')))",
  ]),
]));

// Firebaseのルールは日付加算がない。年末は末尾の9の繰上げを含む全4桁の遷移を検査する。
const pad = v => String(v).padStart(2, "0");
const neighbors = Array.from({length: 11}, (_, i) => ["-" + pad(i + 1), "-" + pad(i + 2)]);
for (let carry = 0; carry < 4; carry++) {
  for (let d = 0; d <= 8; d++) neighbors.push([d + "9".repeat(carry) + "-12", (d + 1) + "0".repeat(carry) + "-01"]);
}
const prev = "newData.parent().child($slot === '1' ? '0' : $slot === '2' ? '1' : $slot === '3' ? '2' : $slot === '4' ? '3' : '4').val()";
const orderGuard = all([
  "$slot.matches(/^[0-5]$/)", "newData.isString()", "newData.val().matches(/^[1-9]\\d{3}-(0[1-9]|1[0-2])$/)",
  "($slot === '0' || (" + prev + " < newData.val() && " +
    any(neighbors.map(([from, to]) => prev + ".replace('" + from + "', '" + to + "') === newData.val()")) + "))",
]);
const amountAt = i => "newData.child('months').child(" + monthAt("newData", i) + ".val()).child('amount')";
const planGuard = all([
  "newData.hasChildren(['total', 'months', 'order'])",
  integer("newData.child('total')"),
  "newData.child('total').val() > 0",
  "newData.child('order').hasChildren(['0', '1'])",
  ...slots.slice(3).map(i => "(!" + monthAt('newData', i) + ".exists() || " + monthAt('newData', i - 1) + ".exists())"),
  ...slots.map(i => "(!" + monthAt('newData', i) + ".exists() || " + amountAt(i) + ".isNumber())"),
  "newData.child('total').val() === " + slots.map(i =>
    "(" + monthAt('newData', i) + ".exists() ? " + amountAt(i) + ".val() : 0)").join(" + "),
]);
const rowFields = ["amount", "introducerId", "introducerName", "feeType", "cancelled"];
const payee = "newData.child('introducerId')";
const lock = "root.child($workspace).child('introducerDeletionLocks').child(" + payee + ".val())";
const usable = "newData.parent().parent().parent().parent().parent().child('introducers').child(" + payee + ".val()).child('entryAdvisoryEnabled').val() === true";
const noCommit = "!root.child($workspace).child('introducerDeletionCommits').child(" + payee + ".val()).exists()";
const oldPayee = "data.child('introducerId').val()";
const mutableRow = all([
  "!data.child('cancelled').exists()",
  "root.child($workspace).child('introducers').child(" + oldPayee + ").exists()",
  "!root.child($workspace).child('introducerDeletionCommits').child(" + oldPayee + ").exists()",
]);
const monthGuard = all([
  "newData.hasChildren(['amount', 'introducerId', 'introducerName', 'feeType'])",
  "$month.matches(/^\\d{4}-(0[1-9]|1[0-2])$/)",
  any(slots.map(i => monthAt("newData.parent().parent()", i) + ".val() === $month")),
  integer("newData.child('amount')"),
  payee + ".isString()", payee + ".val().matches(/^[A-Za-z0-9_-]+$/)",
  "newData.child('introducerName').isString() && newData.child('introducerName').val().matches(/.*[^ 　\\t\\r\\n].*/)",
  "newData.child('feeType').isString() && newData.child('feeType').val().matches(/^(none|sales10|netSales10|gross10|higherSalesGross10|higherNetSalesGross10)$/)",
  "(!newData.child('cancelled').exists() || newData.child('cancelled').val() === 'departed' || newData.child('cancelled').val() === 'manual')",
  "(" + unchanged("introducerId") + " || (" + usable + " && " + noCommit + " && (!" + lock + ".exists() || " + lock + ".child('expiresAt').val() <= now)))",
  "(!data.exists() || " + mutableRow + " || " + all(rowFields.slice(0, 4).map(unchanged)) + ")",
  "(data.child('cancelled').val() !== 'manual' || newData.child('cancelled').val() === 'manual')",
  "(" + opened("$month") + " || " + all(rowFields.map(unchanged)) + ")",
]);
const installments = {
  ...check(planGuard),
  order: { $slot: check(orderGuard) },
  months: { $month: { ...check(monthGuard), $field: check("$field.matches(/^(amount|introducerId|introducerName|feeType|cancelled)$/)") } },
  total: check("newData.isNumber()"),
  $other: check("false"),
};

const none = "newData.child('feeType').val() === 'none'";
const adopted = "newData.child('adopted').val() === '紹介料発生なし'";
const paymentGuard = both(all([
  "(!newData.child('attendanceAdvisoryEnabled').exists() || newData.child('attendanceAdvisoryEnabled').isBoolean())",
  "(!newData.child('entryAdvisoryEnabled').exists() || newData.child('entryAdvisoryEnabled').isBoolean())",
  "(newData.child('attendanceAdvisoryEnabled').val() !== false || newData.child('attendanceAdvisory').val() === 0)",
  "(newData.child('entryAdvisoryEnabled').val() !== false || newData.child('entryAdvisory').val() === 0)",
  "(!newData.child('entryInstallment').exists() || newData.child('entryAdvisoryEnabled').val() === true)",
  "((!" + "(" + none + ") && !(" + adopted + ")) || " + all([
    none, "(" + adopted + " || newData.child('adopted').val() === '入店顧問料のみ')",
    "newData.child('salesFee').val() === 0", "newData.child('grossFee').val() === 0",
    "newData.child('advisory').val() === newData.child('attendanceAdvisory').val() + newData.child('entryAdvisory').val()",
    "newData.child('total').val() === newData.child('advisory').val()",
  ]) + ")",
]));
const detail = {
  ...check(all([
    "newData.hasChildren(['total', 'remaining', 'index', 'count'])",
    ...["total", "remaining", "index", "count"].map(key => integer("newData.child('" + key + "')")),
    "newData.child('total').val() > 0",
    "newData.child('index').val() >= 1", "newData.child('index').val() <= newData.child('count').val()",
    "newData.child('count').val() >= 2", "newData.child('count').val() <= 6",
    integer("newData.parent().child('entryAdvisory')"),
    "newData.child('total').val() >= newData.child('remaining').val() + newData.parent().child('entryAdvisory').val()",
    "(newData.child('index').val() !== newData.child('count').val() || newData.child('remaining').val() === 0)",
  ])),
  $field: check("$field.matches(/^(total|remaining|index|count)$/)"),
};

// 新しい検証式だけを検査・除外する。未知の差分は既存の指紋検査に残す。
function transform(input, undo) {
  const copy = structuredClone(input);
  const w = copy.$workspace;
  function suffix(node, guard) {
    const tail = " && " + guard;
    if (undo) {
      assert.ok(node[".validate"].endsWith(tail));
      node[".validate"] = node[".validate"].slice(0, -tail.length);
    } else {
      assert.ok(!node[".validate"].includes(tail));
      node[".validate"] += tail;
    }
  }
  function add(node, key, value) {
    if (undo) {
      assert.deepEqual(node[key], value);
      delete node[key];
    } else {
      assert.equal(node[key], undefined);
      node[key] = structuredClone(value);
    }
  }
  const cast = w.casts.$id;
  const payment = w.accountingMonthSnapshots.$month.$revision.introducerPayments.$index;
  for (const node of [w.introducers.$id, w.introducerEntryEvents.$month.$castId]) {
    const old = "newData.child('feeType').val() === 'higherNetSalesGross10'";
    const fresh = old + " || (" + workspaces + " && " + none + ")";
    assert.equal(node[".validate"].includes(fresh), undo);
    assert.ok(node[".validate"].includes(old));
    node[".validate"] = node[".validate"].replace(undo ? fresh : old, undo ? old : fresh);
  }
  const monthly = cast.monthlyIntroducers.$month.feeType;
  const original = "newData.isString() && newData.val().matches(/^(sales10|netSales10|gross10|higherSalesGross10|higherNetSalesGross10)$/)";
  const next = "(" + original + ") || (" + workspaces + " && newData.val() === 'none')";
  assert.equal(monthly[".validate"], undo ? next : original);
  monthly[".validate"] = undo ? original : next;
  suffix(cast, castGuard);
  suffix(payment, paymentGuard);
  add(cast, "entryInstallments", installments);
  add(payment, "entryInstallment", detail);
  return copy;
}
export const withEntryInstallmentRules = input => transform(input, false);
export const withoutEntryInstallmentRules = input => transform(input, true);
