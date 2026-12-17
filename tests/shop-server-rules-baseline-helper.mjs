import assert from "node:assert/strict";

// 店舗ブラウザには業務DBの権限を持たせない。専用の実行主体も、対応する環境だけで有効。
export const shopServiceRole = (workspace) => workspace === "accounting-dev" ? "shopServerDev" : "shopServerMain";
const actor = "root.child('users').child(auth.uid).child('role').val()";
const oldShop = actor + " === 'shop'";
const op = actor + " === 'op'";
const accounting = actor + " === 'accounting'";
const dev = actor + " === 'shopServerDev'";
const main = actor + " === 'shopServerMain'";
const server = "(($workspace === 'accounting-dev' && " + dev + ") || ($workspace === 'accounting' && " + main + "))";
const operator = "newData.child('shopOperatorUid')";
const verifiedShop = operator + ".isString() && " + operator + ".val().matches(/^[a-zA-Z0-9_-]{1,128}$/) && root.child('users').child(" + operator + ".val()).child('role').val() === 'shop'";
const submit = "(" + server + " && newData.child('status').val() === 'submitted' && (!data.exists() || data.child('status').val() === 'returned') && " + verifiedShop + ")";
const revise = "(" + server + " && root.child($workspace).child('history').child($id).child('status').val() === 'returned' && "
  + verifiedShop + " && " + operator + ".val() === newData.parent().parent().parent().child('history').child($id).child('shopOperatorUid').val())";

function trialWrite(collection) {
  const cast = collection === "casts";
  const key = "newData.child('trialMonthKey').val()";
  const absence = ["deletedBy", "deletedAt", "hiredAt", "departedAt", "hourlyRates", "hourlyRate",
    "convertedFromTrialId", cast ? "convertedToCastId" : "convertedToStaffId", "employmentType", "conversionLock"];
  const immutable = ["name", "createdAt", "trialDate", "trialHourlyRate", "note", "id"];
  if (cast) {
    absence.push("entryCancelledAt", "entryCancellationToken", "departureLockToken");
    immutable.push("legalName", "introducerId", "entryAdvisoryFee", "attendanceAdvisoryFee");
  }
  // RTDBではオブジェクト全体の値比較に依存せず、同月の各キーと登録値を検査する。
  const added = Array.from({ length: 30 }, (_, index) => {
    const field = ".child('trialDailyRates/' + " + key + " + '-" + String(index + 2).padStart(2, "0") + "').exists()";
    return "(!data" + field + " && newData" + field + ")";
  });
  const same = (child, method = "val") => "newData.child(" + child + ")." + method + "() === data.child(" + child + ")." + method + "()";
  const repeat = [
    "data.exists()", "data.child('status').val() === 'trial'",
    ...immutable.map((field) => same("'" + field + "'")),
    "newData.child('updatedAt').val() !== data.child('updatedAt').val()",
    "(!data.child('trialMonthKey').exists() || data.child('trialMonthKey').val() === " + key + ")",
  ];
  if (cast) {
    repeat.push("newData.child('previousUpdatedAt').val() === data.child('updatedAt').val()",
      same("'trialHourlyRates/' + " + key), same("'monthlyIntroducers/' + " + key, "exists"));
    for (const term of ["id", "name", "feeType", "attendanceAdvisoryEnabled", "entryAdvisoryEnabled", "attendanceAdvisoryFee", "entryAdvisoryFee"]) {
      repeat.push(same("'monthlyIntroducers/' + " + key + " + '/" + term + "'"));
    }
  }
  repeat.push("(" + added.join(" || ") + ")");
  return "(" + [server, "newData.child('status').val() === 'trial'", "newData.child('trialMonthKey').isString()",
    ...absence.map((field) => "!newData.child('" + field + "').exists()"),
    "((!data.exists() && !newData.child('trialDailyRates').exists()) || (" + repeat.join(" && ") + "))",
  ].join(" && ") + ")";
}

// 旧版の指紋テストでは、今回の変更箇所を式単位で検証した上でのみ逆変換する。
function transform(input, undo) {
  const copy = structuredClone(input), w = copy.$workspace;
  const authRole = { ".read": "auth != null && (" + dev + " || " + main + ")" };
  if (undo) {
    assert.deepEqual(copy.users.$uid.role, authRole);
    delete copy.users.$uid.role;
  } else {
    assert.equal(copy.users.$uid.role, undefined);
    copy.users.$uid.role = authRole;
  }
  function replace(node, key, old, next) {
    const [from, to] = undo ? [next, old] : [old, next];
    assert.ok(node[key].includes(from), "保護式を特定できません " + key + " " + from.slice(0, 120));
    node[key] = node[key].replaceAll(from, to);
  }
  const read = (node) => replace(node, ".read", oldShop, server);
  const write = (node, condition = server) => replace(node, ".write", oldShop, condition);
  for (const path of ["introducerDeletionLocks", "introducerDeletionCommits", "castDepartureLock", "casts",
    "staff", "drivers", "introducers", "liquorCosts", "castNameClaims", "liquorClaims", "posSubmissionClaims",
    "dailyClosingDeletionLock", "history", "beautyMonths", "transportMonths", "introducerEntryEvents",
    "introducerMonthEvents", "accountingMonthStates", "cashManagementLock", "cashRevisions"]) read(w[path]);
  read(w.config.cashFloat);
  read(w.config.transportSettings);
  // 経理と同じ計算元から必要な順位表だけをサーバーで作る。月次の書込権限は変更しない。
  for (const node of [w.accountingMonthSnapshots, w.accountingAdjustments]) {
    replace(node, ".read", accounting + " || " + op, server + " || " + accounting + " || " + op);
  }
  read(w.accountingMonthSnapshots.$month.$revision.castSalesRankingRoster);
  const adjustments = w.accountingAdjustments.$month;
  read(adjustments.driverRemoteAllowance);
  if (!undo) read(adjustments.castInputs);
  replace(adjustments.castInputs, ".read", actor + " !== 'shop'", "!" + server);
  if (undo) read(adjustments.castInputs);

  for (const node of [w.introducerDeletionLocks.$introducerId, w.introducerDeletionCommits.$introducerId,
    w.castDepartureLock, w.drivers.$id, w.introducers.$id, w.liquorCosts.$id, w.castNameClaims.$key,
    w.liquorClaims.$key, w.config.cashFloat, w.introducerEntryEvents.$month.$castId, w.introducerMonthEvents.$month.$castId]) {
    replace(node, ".write", oldShop + " || " + accounting, accounting);
  }
  replace(w.dailyClosingDeletionLock, ".write", oldShop + " || " + op, op);
  write(w.posSubmissionClaims.$key);
  write(w.config.transportSettings);
  for (const month of [w.transportMonths.$month, w.beautyMonths.$month]) {
    for (const node of [month.casts.$personId.$date, month.revision, month.updatedAt, month.updatedBy]) write(node);
  }
  write(w.transportMonths.$month.drivers.$personId.$date);
  for (const path of ["casts", "staff"]) {
    write(w[path].$id, trialWrite(path));
    replace(w[path].$id.trialDailyRates.$date, ".validate", oldShop, server);
  }
  write(w.history.$id, submit);
  write(w.cashManagementLock, "(" + server + " && (newData.exists() ? newData.child('operation').val() === 'submit' : data.child('operation').val() === 'submit'))");
  const revision = w.cashRevisions.$id.$operationId;
  write(revision, revise);
  const fields = "$field.matches(/^(schema|dailyId|businessDate|operationId|cashManagementToken|beforeCash|beforeRecordJson|beforeUpdatedAt|beforeStatus|actor|createdAtMs|reason)$/)";
  replace(revision.$field, ".validate", fields, fields + " || ($field === 'shopOperatorUid' && " + server + ")");
  return copy;
}

export const withShopServerRules = (rules) => transform(rules, false);
export const withoutShopServerRules = (rules) => transform(rules, true);
