import assert from "node:assert/strict";

const cash = "root.child($workspace).child('cashManagementLock')";
const owner = "root.child('users').child(auth.uid).child('role').val()";
const state = (month) => "root.child($workspace).child('accountingMonthStates').child(" + month + ")";
const open = (month) => "(!" + state(month) + ".exists() || " + state(month) + ".child('status').val() === 'open')";
const money = "newData.isNumber() && newData.val() > 0 && newData.val() <= 9007199254740991 && newData.val() % 1 === 0";
const monthKey = (record) => record + ".child('trialMonthKey').val()";
const convertedKey = (path) => path === "casts" ? "convertedToCastId" : "convertedToStaffId";
const editable = (path, old, next) => [
  old + ".child('status').val() === 'trial'",
  next + ".child('status').val() === 'trial'",
  "!" + old + ".child('" + convertedKey(path) + "').exists()",
  "!" + next + ".child('" + convertedKey(path) + "').exists()",
  "!" + next + ".child('deletedAt').exists()",
  "!" + next + ".child('conversionLock').exists()",
  "(!" + old + ".child('conversionLock').exists() || " + old + ".child('conversionLock').child('expiresAt').val() <= now)",
  old + ".child('trialDate').val() === " + next + ".child('trialDate').val()",
  old + ".child('updatedAt').val() !== " + next + ".child('updatedAt').val()",
  open(monthKey(next)),
].join(" && ");

function dayRule(path) {
  const old = "data.parent().parent()", next = "newData.parent().parent()";
  return {
    ".validate": "newData.hasChildren() && newData.parent().child('status').val() === 'trial' && newData.parent().child('trialMonthKey').isString()",
    $date: {
      ".validate": [
        "$date.matches(/^\\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\\d|3[01])|(0[469]|11)-(0[1-9]|[12]\\d|30)|02-(0[1-9]|1\\d|2[0-9]))$/)",
        "$date.beginsWith(" + monthKey(next) + " + '-')",
        "$date > " + next + ".child('trialDate').val()",
        money,
        "(newData.val() === data.val() || (!data.exists() && (" + owner + " === 'shop' || " + owner + " === 'op') && " + editable(path, old, next) + "))",
      ].join(" && "),
    },
  };
}

// RTDB の .validate は削除した子では実行されない。初回より後になり得る
// 02～31日の既存キーを親で検証し、対象日だけの排他ロックを要求する。
function masterGuard(path) {
  const key = monthKey("newData"), oldKey = monthKey("data");
  const lockId = cash + ".child('id').val()";
  const prefix = "'" + path + "_' + $id + '_'";
  const removeLock = [
    cash + ".child('operation').val() === 'removeTrialDay'",
    cash + ".child('month').val() === " + oldKey,
    cash + ".child('owner').val() === auth.uid",
    cash + ".child('expiresAt').val() > now",
    editable(path, "data", "newData"),
  ].join(" && ");
  const keepDays = Array.from({ length: 30 }, (_, index) => {
    const date = oldKey + " + '-" + String(index + 2).padStart(2, "0") + "'";
    const child = ".child('trialDailyRates/' + " + date + ").exists()";
    return "(!data" + child + " || newData" + child + " || " + lockId + " === " + prefix + " + " + date + ")";
  });
  const unchanged = "newData.child('trialDate').val() === data.child('trialDate').val()";
  return [
    "(data.child('status').val() !== 'trial' || (newData.child('status').val() === 'trial' && newData.child('trialHourlyRate').val() === data.child('trialHourlyRate').val() && (" + unchanged + " || (!data.child('" + convertedKey(path) + "').exists() && !data.child('trialDailyRates').exists()))))",
    "((data.exists() && !data.child('trialMonthKey').exists() || newData.child('status').val() !== 'trial') || newData.child('trialMonthKey').exists())",
    "(!newData.child('trialMonthKey').exists() || (newData.child('status').val() === 'trial' && newData.child('trialMonthKey').isString() && " + key + ".matches(/^\\d{4}-(0[1-9]|1[0-2])$/) && newData.child('trialDate').val().beginsWith(" + key + " + '-') && (" + key + " === " + oldKey + " || " + open(key) + ")))",
    "(!data.child('trialDailyRates').exists() || ((!" + cash + ".exists() || !" + lockId + ".beginsWith(" + prefix + ") || (" + removeLock + ")) && " + keepDays.join(" && ") + "))",
  ].join(" && ");
}

const roleExtra = (which) => " || (" + which + ".child('operation').val() === 'removeTrialDay' && " + owner + " === 'accounting')";
const op = "newData.child('operation').val() === 'cancelCastConversion'";
const extended = "(" + op + " || newData.child('operation').val() === 'removeTrialDay')";
const correction = {
  ".validate": "newData.val() === true && newData.parent().child('kind').val() === 'trial' && "
    + money.replaceAll("newData.", "newData.parent().child('hourlyRate')."),
};
const legacyMonthlyGuard = " && (!data.parent().parent().exists() || newData.val() === data.val())";

function mutate(value, remove) {
  const copy = structuredClone(value);
  const root = copy.$workspace;
  function change(node, field, source, replacement) {
    const [before, after] = remove ? [replacement, source] : [source, replacement];
    assert.ok(node[field].includes(before), "対象の保護式を特定できません。");
    node[field] = node[field].replaceAll(before, after);
  }
  function child(node, key, rule) {
    if (remove) {
      assert.deepEqual(node[key], rule);
      delete node[key];
    } else {
      assert.equal(node[key], undefined);
      node[key] = rule;
    }
  }
  for (const path of ["casts", "staff"]) {
    const target = root[path].$id;
    const start = "!newData.exists() || (";
    const mark = target[".validate"].indexOf(start);
    assert.ok(mark >= 0);
    const prefix = target[".validate"].slice(0, mark + start.length);
    const addition = masterGuard(path) + " && ";
    const rest = target[".validate"].slice(prefix.length);
    if (remove) assert.ok(rest.startsWith(addition));
    target[".validate"] = prefix + (remove ? rest.slice(addition.length) : addition + rest);
    child(target, "trialDailyRates", dayRule(path));
  }
  const monthly = root.casts.$id.trialHourlyRates.$month;
  if (remove) assert.ok(monthly[".validate"].endsWith(legacyMonthlyGuard));
  monthly[".validate"] = remove ? monthly[".validate"].slice(0, -legacyMonthlyGuard.length) : monthly[".validate"] + legacyMonthlyGuard;
  child(root.history.$id.casts.$index, "trialRateCorrected", correction);
  const lock = root.cashManagementLock;
  for (const snapshot of ["data", "newData"]) {
    const legacy = " || (" + snapshot + ".child('operation').val() === 'cancelCastConversion' && " + owner + " === 'accounting')";
    change(lock, ".write", legacy, legacy + roleExtra(snapshot));
  }
  change(lock, ".validate", op, extended);
  return copy;
}

// 本機能以外の保護式は、従来の指紋を変更せず比較する。
export const withTrialDayRules = (value) => mutate(value, false);
export const withoutTrialDayRules = (value) => mutate(value, true);
