import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const rulesFile = new URL("../database.rules.json", import.meta.url);
const databaseRules = JSON.parse(await readFile(rulesFile, "utf8")).rules.$workspace;
const repositorySource = await readFile(new URL("../src/lib/firebase/repository.ts", import.meta.url), "utf8");

test("キャスト時給ルールは新しい0円を拒否し、旧0円の不変値だけを許容する", () => {
  const statusRule = databaseRules.casts.$id.status[".validate"];
  const monthlyRule = databaseRules.casts.$id.hourlyRates.$month[".validate"];
  const trialRule = databaseRules.casts.$id.trialHourlyRate[".validate"];
  assert.match(statusRule, /hourlyRates'\)\.hasChildren\(\)/);
  assert.match(statusRule, /trialHourlyRate'\)\.exists\(\)/);
  assert.match(monthlyRule, /newData\.val\(\) > 0/);
  assert.match(monthlyRule, /data\.exists\(\) && data\.val\(\) === 0 && newData\.val\(\) === 0/);
  assert.match(monthlyRule, /data\.parent\(\)\.parent\(\).*status.*!== 'trial'/);
  assert.match(trialRule, /status.*!== 'trial'/);
  assert.match(trialRule, /newData\.val\(\) > 0/);
  assert.match(trialRule, /data\.parent\(\).*status.*=== 'trial'/);
});

test("スタッフ時給ルールは在籍・体入それぞれの使用項目を正数に限定する", () => {
  const statusRule = databaseRules.staff.$id.status[".validate"];
  const hourlyRule = databaseRules.staff.$id.hourlyRate[".validate"];
  const trialRule = databaseRules.staff.$id.trialHourlyRate[".validate"];
  assert.match(statusRule, /hourlyRate'\)\.exists\(\)/);
  assert.match(statusRule, /trialHourlyRate'\)\.exists\(\)/);
  assert.match(hourlyRule, /status.*=== 'trial'/);
  assert.match(hourlyRule, /newData\.val\(\) > 0/);
  assert.match(hourlyRule, /data\.parent\(\).*status.*!== 'trial'/);
  assert.match(trialRule, /status.*!== 'trial'/);
  assert.match(trialRule, /newData\.val\(\) > 0/);
  assert.match(trialRule, /data\.parent\(\).*status.*=== 'trial'/);
});

test("スタッフ月度時給ルールは9月以降・採用月以降の正数と旧画面の防御を要求する", () => {
  const rules = databaseRules.staff.$id;
  assert.match(rules.status[".validate"], /hourlyRates'\)\.hasChildren\(\)/);
  assert.match(rules.hourlyRates.$month[".validate"], /\$month >= '2026-09'/);
  assert.match(rules.hourlyRates.$month[".validate"], /\$month \+ '-31' >=.*hiredAt/);
  assert.match(rules.hourlyRates.$month[".validate"], /newData\.val\(\) > 0/);
  assert.match(rules[".validate"], /!data\.child\('hourlyRates'\)\.exists\(\) \|\| newData\.child\('hourlyRates'\)\.hasChildren\(\)/);
  assert.match(rules[".validate"], /newData\.child\('hourlyRate'\)\.val\(\) === data\.child\('hourlyRate'\)\.val\(\)/);
});

test("スタッフ月度時給ルールの条件を新規・移行・旧画面で実行検証する", () => {
  const snap = (tree, path = []) => {
    const value = path.reduce((parent, key) => parent?.[key], tree) ?? null;
    return { val: () => value, exists: () => value !== null,
      isString: () => typeof value === "string", isNumber: () => typeof value === "number" && Number.isFinite(value),
      hasChildren: (keys) => value !== null && typeof value === "object" && Object.keys(value).length > 0
        && (!keys || keys.every((key) => value[key] !== undefined && value[key] !== null)),
      child: (key) => snap(tree, [...path, key]), parent: () => snap(tree, path.slice(0, -1)) };
  };
  const evaluate = (rule, before, after, path = [], month) => Boolean(new Function("data", "newData", "auth", "$month",
    `return (${rule.replaceAll(".matches(", ".match(")});`)(snap(before, path), snap(after, path), { uid: "op" }, month));
  const rules = databaseRules.staff.$id;
  const old = { name: "スタッフ", status: "active", hiredAt: "2026-08-01", hourlyRate: 1500, createdAt: "a", updatedAt: "b" };
  const migrated = { ...old, hourlyRates: { "2026-09": 1500 }, updatedAt: "c" };
  assert.equal(evaluate(rules[".validate"], old, migrated), true);
  assert.equal(evaluate(rules.status[".validate"], old, migrated, ["status"]), true);
  assert.equal(evaluate(rules[".validate"], old, { ...old, hourlyRate: 1800, updatedAt: "c" }), false);
  assert.equal(evaluate(rules[".validate"], migrated, { ...old, updatedAt: "d" }), false);
  const monthlyOnly = { name: "新規", status: "active", hiredAt: "2026-09-01", hourlyRates: { "2026-09": 1800 }, createdAt: "a", updatedAt: "b" };
  assert.equal(evaluate(rules[".validate"], null, monthlyOnly), true);
  assert.equal(evaluate(rules.status[".validate"], null, monthlyOnly, ["status"]), true);
  assert.equal(evaluate(rules.status[".validate"], null, old, ["status"]), false);
  for (const [month, amount, hiredAt, allowed] of [
    ["2026-09", 1500, "2026-09-30", true], ["2026-08", 1500, "2026-08-01", false],
    ["2026-09", 1500, "2026-10-01", false], ["2026-13", 1500, "2026-09-01", false],
    ["2026-09", 0, "2026-09-01", false], ["2026-10", 1800, "2026-09-01", true],
    ["2026-09", 1500.5, "2026-09-01", false], ["2026-09", Number.MAX_SAFE_INTEGER + 1, "2026-09-01", false],
  ]) {
    assert.equal(evaluate(rules.hourlyRates.$month[".validate"], null,
      { ...monthlyOnly, hiredAt, hourlyRates: { [month]: amount } }, ["hourlyRates", month], month), allowed);
  }
});

test("送迎ドライバー日給ルールは正数または旧レコードの不変値だけを許容する", () => {
  const driverRule = databaseRules.drivers.$id[".validate"];
  assert.match(driverRule, /dailyRate'\)\.val\(\) > 0/);
  assert.match(driverRule, /data\.exists\(\).*data\.child\('dailyRate'\)\.val\(\) === 0.*newData\.child\('dailyRate'\)\.val\(\) === 0/);
});

test("紹介者削除・再設定履歴は権限・月・版・操作者・内容を検証する", () => {
  const eventRules = databaseRules.introducerMonthEvents;
  const writeRule = eventRules.$month.$castId[".write"];
  const validateRule = eventRules.$month.$castId[".validate"];
  assert.match(eventRules[".read"], /role.*shopServerDev.*shopServerMain.*accounting.*op/);
  assert.doesNotMatch(writeRule, /shop/);
  assert.match(writeRule, /\$month\.matches/);
  assert.match(writeRule, /accountingFinalizeLock/);
  assert.match(writeRule, /state'\)\.val\(\) === 'deleted'/);
  assert.match(writeRule, /state'\)\.val\(\) === 'reassigned'/);
  assert.match(writeRule, /casts'\)\.child\(\$castId\).*updatedAt.*newData\.parent\(\)\.parent\(\)\.parent\(\)\.child\('casts'\)/);
  // 既存deletedイベントを単独更新して保存順だけ後ろへ動かす改ざんを拒否する。
  assert.match(writeRule, /data\.child\('state'\)\.val\(\) === 'deleted'.*newData\.child\('state'\)\.val\(\) === 'deleted'/);
  assert.match(writeRule, /root\.child\(\$workspace\)\.child\('introducers'\).*newData\.parent\(\)\.parent\(\)\.parent\(\)\.child\('introducers'\)/);
  assert.match(writeRule, /sourceCastId.*newData\.parent\(\)\.child.*state'\)\.val\(\) === 'reassigned'/);
  assert.match(validateRule, /data\.child\('state'\)\.val\(\) === 'reassigned'/);
  assert.match(validateRule, /sourceCastId/);
  assert.match(validateRule, /newData\.parent\(\)\.parent\(\)\.parent\(\).*child\('casts'\)/);
  assert.match(validateRule, /convertedFromTrialId/);
  assert.match(validateRule, /data\.exists\(\).*sourceCastId.*child\('state'\)\.val\(\) === 'reassigned'/);
  assert.match(validateRule, /!newData\.parent\(\)\.parent\(\)\.parent\(\).*child\('introducers'\)/);
  assert.match(validateRule, /newData\.child\('id'\)\.val\(\) === \$castId/);
  assert.match(validateRule, /newData\.child\('month'\)\.val\(\) === \$month/);
  assert.match(validateRule, /deletedAt'\)\.val\(\)\.matches/);
  assert.match(validateRule, /createdAt'\)\.val\(\)\.matches/);
  assert.match(validateRule, /updatedAt'\)\.val\(\)\.matches/);
  assert.match(validateRule, /reassignedAt'\)\.val\(\)\.matches/);
  assert.match(validateRule, /revision'\)\.val\(\) === data\.child\('revision'\)\.val\(\) \+ 1/);
  assert.match(validateRule, /updatedBy'\)\.val\(\) === auth\.uid/);
  assert.match(validateRule, /deletedBy'\)\.val\(\) === auth\.uid/);
  assert.match(validateRule, /reassignedAt'\)\.val\(\) !== data\.child\('reassignedAt'\)\.val\(\).*reassignedBy'\)\.val\(\) === auth\.uid/);
  assert.match(validateRule, /reassignedAt'\)\.val\(\) === data\.child\('reassignedAt'\)\.val\(\).*reassignedBy'\)\.val\(\) === data\.child\('reassignedBy'\)\.val\(\)/);
  assert.match(validateRule, /attendanceAdvisoryFee/);
  assert.match(validateRule, /entryAdvisoryFee/);
  assert.match(validateRule, /child\('introducer'\)\.child\('name'\)\.val\(\) === newData\.parent\(\)\.parent\(\)\.parent\(\).*child\('introducers'\)/);
  assert.match(validateRule, /child\('introducer'\)\.child\('feeType'\)\.val\(\) === newData\.parent\(\)\.parent\(\)\.parent\(\).*child\('introducers'\)/);
});

test("紹介者履歴を伴うキャスト原子的保存は直前updatedAtをCAS検証する", () => {
  const previousUpdatedAtRule = databaseRules.casts.$id.previousUpdatedAt[".validate"];
  const castParentValidate = databaseRules.casts.$id[".validate"];
  assert.match(previousUpdatedAtRule, /newData\.val\(\) === data\.val\(\)/);
  assert.match(previousUpdatedAtRule, /newData\.parent\(\)\.child\('updatedAt'\)\.val\(\) === data\.parent\(\)\.child\('updatedAt'\)\.val\(\)/);
  assert.match(previousUpdatedAtRule, /newData\.val\(\) === data\.parent\(\)\.child\('updatedAt'\)\.val\(\)/);
  assert.match(castParentValidate, /\$workspace === 'accounting'.*previousUpdatedAt.*data\.child\('updatedAt'\)/);
  assert.match(repositorySource, /applyCastAndIntroducerPlansAtomically/);
  assert.match(repositorySource, /hasAtomicFinancialEventPlan\s*=\s*Object\.keys\(entryEventPlan\)[\s\S]*Object\.keys\(introducerMonthEventPlan\)/);
  assert.match(repositorySource, /previousUpdatedAt:\s*before\?\.updatedAt/);
  assert.match(repositorySource, /export async function deleteCast[\s\S]*previousUpdatedAt:\s*row\.updatedAt/);
  assert.match(repositorySource, /\[`casts\/\$\{castId\}`\]: expectedCast/);
  assert.match(repositorySource, /const directExisting = existingCandidates\.find/);
  assert.match(repositorySource, /revision: directExisting \? directExisting\.revision \+ 1 : 1/);
  assert.match(repositorySource, /castUpdatedMonth > month && historicalEventIsValid/);
  assert.match(repositorySource, /historicalEventIsValid = Boolean\(event[\s\S]*event\.introducerId[\s\S]*event\.amount/);
  assert.match(repositorySource, /operationMonth !== desiredMonth[\s\S]*before\?\.hiredAt === next\.hiredAt/);
});

test("紹介者削除ロック・commit・キャスト更新は同じ原子的削除へ結び付く", () => {
  const lockWrite = databaseRules.introducerDeletionLocks.$introducerId[".write"];
  const commitRule = databaseRules.introducerDeletionCommits.$introducerId;
  const commitWrite = commitRule[".write"];
  const commitValidate = commitRule[".validate"];
  const castValidate = databaseRules.casts.$id[".validate"];
  const introducerWrite = databaseRules.introducers.$id[".write"];
  const driverWrite = databaseRules.drivers.$id[".write"];

  assert.match(lockWrite, /accountingFinalizeLock/);
  assert.match(lockWrite, /data\.child\('owner'\)\.val\(\) === auth\.uid \|\| data\.child\('expiresAt'\)\.val\(\) <= now/);
  assert.match(databaseRules.introducerDeletionLocks.$introducerId[".validate"], /acquiredAtMs'\)\.val\(\) === now/);
  assert.match(commitWrite, /\$workspace === 'accounting' \|\| \$workspace === 'accounting-dev'/);
  assert.match(commitWrite, /accountingMonthStates.*child\(newData\.child\('month'\)\.val\(\)\).*status.*open/);
  assert.match(commitWrite, /newData\.child\('token'\)\.val\(\) === root.*introducerDeletionLocks.*child\('token'\)\.val\(\)/);
  assert.match(commitWrite, /introducerDeletionLocks.*child\('expiresAt'\)\.val\(\) > now/);
  assert.match(commitWrite, /!newData\.parent\(\)\.parent\(\)\.child\('introducerDeletionLocks'\)/);
  assert.match(commitValidate, /completedAtMs'\)\.val\(\) === now/);
  assert.match(commitValidate, /deletedAtMs'\)\.val\(\) === root.*introducerDeletionLocks.*acquiredAtMs/);
  assert.equal(commitRule.linkedCastIds[".validate"], "newData.hasChildren()");
  assert.match(commitRule.linkedCastIds.$castId[".validate"], /casts.*introducerId.*\$introducerId/);
  assert.match(castValidate, /introducerDeletionLocks/);
  assert.match(introducerWrite, /introducerDeletionCommits.*token/);
  assert.match(introducerWrite, /newData\.exists\(\).*introducerDeletionLocks/);
  assert.doesNotMatch(driverWrite, /introducerDeletionLocks/);
  assert.match(databaseRules.accountingFinalizeLock[".write"], /introducerDeletionLocks'\)\.hasChildren/);
});

test("未承認日次の完全削除は権限・状態・版・月次状態を削除ロックで固定する", () => {
  const claimRules = databaseRules.posSubmissionClaims.$key;
  const lockRules = databaseRules.dailyClosingDeletionLock;
  const claimWriteRule = claimRules[".write"];
  const claimValidateRule = claimRules[".validate"];
  const readRule = lockRules[".read"];
  const writeRule = lockRules[".write"];
  const validateRule = lockRules[".validate"];

  assert.match(claimWriteRule, /!newData\.exists\(\) \|\| \$key\.matches\(\/\^\[0-9a-f\]\{64\}\$\//);
  assert.match(claimValidateRule, /!newData\.exists\(\) \|\| \(\$key\.matches\(\/\^\[0-9a-f\]\{64\}\$\//);
  assert.match(readRule, /'shopServerDev'.*'shopServerMain'/);
  assert.match(readRule, /role'\)\.val\(\) === 'op'/);
  assert.match(writeRule, /role'\)\.val\(\) === 'op'/);
  assert.doesNotMatch(writeRule, /shop/);
  assert.match(writeRule, /accountingFinalizeLock/);
  assert.match(writeRule, /history.*status'\)\.val\(\) === 'submitted'/);
  assert.match(writeRule, /history.*status'\)\.val\(\) === 'returned'/);
  assert.match(writeRule, /history.*status'\)\.val\(\) === 'withdrawn'/);
  assert.match(writeRule, /businessDate'\)\.val\(\) === root.*history.*businessDate/);
  assert.match(writeRule, /updatedAt'\)\.val\(\) === root.*history.*updatedAt/);
  assert.match(writeRule, /submissionId'\)\.val\(\) === root.*history.*submissionId/);
  assert.match(writeRule, /checksum'\)\.val\(\) === root.*history.*checksum/);
  assert.match(writeRule, /accountingMonthStates.*status'\)\.val\(\) === 'open'/);
  assert.match(writeRule, /posSubmissionClaims.*claimKey.*id'\)\.val\(\) === newData\.child\('id'/);
  assert.match(validateRule, /owner'\)\.val\(\) === auth\.uid/);
  assert.match(validateRule, /claimKey'\)\.val\(\)\.matches\(\/\^\[0-9a-f\]\{64\}\$\//);
  assert.match(validateRule, /claimKey'\)\.val\(\) === newData\.child\('checksum'/);
  assert.match(validateRule, /acquiredAtMs'\)\.val\(\) === now/);
  assert.match(validateRule, /expiresAt'\)\.val\(\) > now/);
});

test("日次本体・POS重複防止情報・削除ロックを同じ原子的更新で除去する", () => {
  const historyWrite = databaseRules.history.$id[".write"];
  const finalizeWrite = databaseRules.accountingFinalizeLock[".write"];

  assert.match(historyWrite, /data\.exists\(\) && !newData\.exists\(\)/);
  assert.match(historyWrite, /data\.child\('status'\)\.val\(\) === 'submitted'/);
  assert.match(historyWrite, /data\.child\('status'\)\.val\(\) === 'returned'/);
  assert.match(historyWrite, /data\.child\('status'\)\.val\(\) === 'withdrawn'/);
  assert.match(historyWrite, /dailyClosingDeletionLock.*owner'\)\.val\(\) === auth\.uid/);
  assert.match(historyWrite, /dailyClosingDeletionLock.*updatedAt'\)\.val\(\) === data\.child\('updatedAt'/);
  assert.match(historyWrite, /dailyClosingDeletionLock.*submissionId'\)\.val\(\) === data\.child\('submissionId'/);
  assert.match(historyWrite, /dailyClosingDeletionLock.*checksum'\)\.val\(\) === data\.child\('checksum'/);
  assert.match(historyWrite, /posSubmissionClaims.*claimKey.*val\(\) === \$id/);
  assert.match(historyWrite, /!newData\.parent\(\)\.parent\(\)\.child\('dailyClosingDeletionLock'\)\.exists\(\)/);
  assert.match(historyWrite, /!newData\.parent\(\)\.parent\(\)\.child\('posSubmissionClaims'\).*claimKey/);
  assert.match(finalizeWrite, /!newData\.exists\(\) \|\| !root.*dailyClosingDeletionLock.*expiresAt'\)\.val\(\) <= now/);

  assert.match(repositorySource, /export async function deleteUnapprovedClosing[\s\S]*requireUser\(user, \["shop", "op"\]\)/);
  assert.match(repositorySource, /claimKey:\s*posSubmissionClaimKey\(expected\.checksum\)/);
  assert.match(repositorySource, /legacyClaimKey = claimKey\(lock\.submissionId, lock\.checksum\)/);
  assert.match(repositorySource, /const plan: Record<string, null> = \{[\s\S]*\[`history\/\$\{lock\.id\}`\]: null,[\s\S]*\[`posSubmissionClaims\/\$\{lock\.claimKey\}`\]: null,[\s\S]*dailyClosingDeletionLock: null/);
  assert.match(repositorySource, /plan\[`posSubmissionClaims\/\$\{legacyClaimKey\}`\] = null/);
  // 再送は原子的な監査付きupdateへ移行。削除後の復活はルールのCASと新規制約で拒否する。
  assert.match(repositorySource, /applyCashRevisionAtomically/);
  assert.match(historyWrite, /newData\.child\('previousUpdatedAt'\)\.val\(\) === data\.child\('updatedAt'\)\.val\(\)/);
  assert.match(historyWrite, /!newData\.child\('cashRevisionId'\)\.exists\(\) && !newData\.child\('previousUpdatedAt'\)\.exists\(\)/);
  assert.match(repositorySource, /await update\(rootRef\(\), plan\)/);
});

test("日次と紹介者イベントのサーバー保存時刻をdevで必須化し本番旧データを互換にする", () => {
  const statusTimestampRule = databaseRules.history.$id.$field[".validate"];
  const eventParentValidate = databaseRules.introducerMonthEvents.$month.$castId[".validate"];

  assert.match(statusTimestampRule, /accounting-dev'.*submittedAtMs'\)\.isNumber\(\).*val\(\) === now/);
  assert.match(statusTimestampRule, /accounting'.*!newData\.parent\(\)\.child\('submittedAtMs'\)\.exists\(\)/);
  assert.match(statusTimestampRule, /data\.parent\(\)\.child\('submittedAtMs'\).*newData\.parent\(\)\.child\('submittedAtMs'\)/);
  // 部分updateでstate子validateを通らなくても、イベント親で必ず検証する。
  assert.match(eventParentValidate, /accounting-dev'.*updatedAtMs'\)\.isNumber\(\).*val\(\) === now/);
  assert.match(eventParentValidate, /reassignedAtMs/);
  assert.match(eventParentValidate, /data\.child\('reassignedAtMs'\).*newData\.child\('reassignedAtMs'\)/);
  assert.match(repositorySource, /submittedAtMs:\s*serverOrderTimestamp\(\)/);
  assert.match(repositorySource, /updatedAtMs:\s*serverOrderTimestamp\(\)/);
  assert.match(repositorySource, /onValue\([\s\S]*ref\(database, "\.info\/serverTimeOffset"\)[\s\S]*\{ onlyOnce: true \}/);
  assert.doesNotMatch(repositorySource, /get\(ref\(database, "\.info\/serverTimeOffset"\)\)/);
  assert.match(repositorySource, /readOneShotValue<unknown>/);
  assert.match(repositorySource, /new Date\(deletionLock\.acquiredAtMs\)\.toISOString\(\)/);
  assert.match(repositorySource, /cleanupExpiredIntroducerDeletionLocks/);
});

test("月次snapshotはschema 2/3を併存し、売上・バックは10円単位を維持する", () => {
  const snapshot = databaseRules.accountingMonthSnapshots.$month.$revision;
  const day = snapshot.castSalesReports.$index.days.$dayIndex;
  const totals = snapshot.castSalesReports.$index.totals;
  const reward = snapshot.castRewards.$index;

  assert.match(snapshot[".validate"], /schemaVersion'\)\.val\(\) === 2/);
  assert.match(snapshot[".validate"], /schemaVersion'\)\.val\(\) === 3/);
  assert.equal(snapshot.schemaVersion[".validate"], "newData.val() === 2 || newData.val() === 3");
  const calculationVersionRule = snapshot.calculationVersion[".validate"];
  const patterns = [...calculationVersionRule.matchAll(/\.matches\(\/(.+?)\/\)/g)].map((match) => new RegExp(match[1]));
  assert.equal(patterns.length, 2);
  const [permittedCalculationVersion, oneYenCalculationVersion] = patterns;
  assert.equal(permittedCalculationVersion.test("2.13.0"), false);
  assert.equal(permittedCalculationVersion.test("2.13.1"), true);
  assert.equal(permittedCalculationVersion.test("2.14.0"), true);
  assert.equal(permittedCalculationVersion.test("3.0.0"), true);
  assert.equal(permittedCalculationVersion.test("2.20.0"), true);
  assert.equal(oneYenCalculationVersion.test("2.19.9"), false);
  assert.equal(oneYenCalculationVersion.test("2.20.0"), true);
  assert.equal(oneYenCalculationVersion.test("3.0.0"), true);
  assert.match(calculationVersionRule, /schemaVersion'\)\.val\(\) !== 3/);
  for (const row of [day, totals]) {
    for (const key of ["honShimeiSales", "jonaiExtensionSales", "totalSales", "backTotal"]) {
      assert.match(row[key][".validate"], /val\(\) % 10 === 0/);
    }
    assert.match(row.bottleBackByKind.keepBottle[".validate"], /val\(\) % 10 === 0/);
    assert.match(row.bottleBackByKind.champagneWine[".validate"], /val\(\) % 10 === 0/);
  }
  assert.match(day.backs.$backIndex[".validate"], /amount'\)\.val\(\) % 10 === 0/);
  for (const key of [
    "honShimeiSales", "jonaiExtensionSales", "honShimeiBack", "banaiShimeiBack",
    "dohanBack", "bottleBack", "drinkBack",
  ]) assert.match(reward[key][".validate"], /val\(\) % 10 === 0/);

  // POSの実売上は現金・カードを含め1円単位の実額を保持する。
  assert.doesNotMatch(snapshot.sales[".validate"], /% 10/);
});

function valueNode(value, schemaVersion, calculationVersion) {
  return {
    val: () => typeof value === "string" ? {
      matches: (pattern) => pattern.test(value),
      beginsWith: (prefix) => value.startsWith(prefix),
    } : value,
    isNumber: () => typeof value === "number" && Number.isFinite(value),
    isString: () => typeof value === "string",
    hasChildren: (keys = []) => value !== null && typeof value === "object"
      && Object.keys(value).length > 0 && keys.every((key) => value[key] !== undefined && value[key] !== null),
    child: (key) => valueNode(value?.[key], schemaVersion, calculationVersion),
    parent: () => ({ parent: () => ({ parent: () => ({ child: (key) => valueNode(
      key === "schemaVersion" ? schemaVersion : key === "calculationVersion" ? calculationVersion : undefined,
      schemaVersion, calculationVersion,
    ) }) }) }),
  };
}

test("schema 3だけ時給・時給バック合計・採用報酬の1円を許容し、旧schemaと非時給の条件を維持する", () => {
  const reward = databaseRules.accountingMonthSnapshots.$month.$revision.castRewards.$index;
  for (const key of ["hourlyPay", "hourlyAndBack", "adoptedReward"]) {
    const rule = reward[key][".validate"];
    assert.match(rule, /parent\(\)\.parent\(\)\.parent\(\)\.child\('schemaVersion'\)/);
    const permitted = new Function("newData", `return (${rule});`);
    assert.equal(permitted(valueNode(1503, 3)), true);
    assert.equal(permitted(valueNode(1500, 3)), true);
    assert.equal(permitted(valueNode(1503.75, 3)), false);
    assert.equal(permitted(valueNode(-1, 3)), false);
    assert.equal(permitted(valueNode(Number.MAX_SAFE_INTEGER + 1, 3)), false);
    assert.equal(permitted(valueNode(1503, 2)), false);
    assert.equal(permitted(valueNode(1500, 2)), true);
  }
  for (const key of ["honShimeiSales", "jonaiExtensionSales", "honShimeiBack", "banaiShimeiBack", "dohanBack", "bottleBack", "drinkBack"]) {
    const permitted = new Function("newData", `return (${reward[key][".validate"]});`);
    assert.equal(permitted(valueNode(1503, 3)), false);
    assert.equal(permitted(valueNode(1500, 3)), true);
  }
});

for (const workspaceUnderTest of ["accounting-dev", "accounting"]) {
test(`${workspaceUnderTest}のschema 3・Ver2.50.1以降だけ売上報酬の1円と途中計算の小数を許容する`, () => {
  const reward = databaseRules.accountingMonthSnapshots.$month.$revision.castRewards.$index;
  const evaluate = (key, amount, schemaVersion = 3, calculationVersion = "2.50.1", workspace = workspaceUnderTest) =>
    new Function("newData", "$workspace", `return (${reward[key][".validate"]});`)(
      valueNode(amount, schemaVersion, calculationVersion), workspace,
    );

  for (const calculationVersion of ["2.50.1", "2.50.9", "2.50.10", "2.51.0", "2.59.0", "2.60.0", "2.100.0", "3.0.0", "10.0.0"]) {
    assert.equal(evaluate("salesRewardBase", 1_208_264.5, 3, calculationVersion), true, calculationVersion);
    assert.equal(evaluate("salesReward", 724_959, 3, calculationVersion), true, calculationVersion);
  }
  for (const calculationVersion of [undefined, null, 2.501, "", "1.99.999", "2.49.999", "2.50.0", "2.50.01", "2.050.1", "02.50.1", "2.51.00", "3.00.0", "2.50.1-beta", "2.50.1+metadata"]) {
    // Pass the version explicitly through valueNode so undefined tests a missing field.
    for (const key of ["salesRewardBase", "salesReward"]) {
      const permitted = new Function("newData", "$workspace", `return (${reward[key][".validate"]});`);
      assert.equal(permitted(valueNode(1503, 3, calculationVersion), workspaceUnderTest), false, `${key}: ${calculationVersion}`);
      assert.equal(permitted(valueNode(1500, 3, calculationVersion), workspaceUnderTest), true, `${key}: ${calculationVersion}`);
    }
  }
  for (const schemaVersion of [undefined, 2]) {
    for (const key of ["salesRewardBase", "salesReward"]) {
      const permitted = new Function("newData", "$workspace", `return (${reward[key][".validate"]});`);
      assert.equal(permitted(valueNode(1503, schemaVersion, "2.50.1"), workspaceUnderTest), false);
      assert.equal(permitted(valueNode(1500, schemaVersion, "2.50.1"), workspaceUnderTest), true);
    }
  }
  for (const key of ["salesRewardBase", "salesReward"]) {
    for (const amount of [-1, NaN, Infinity, -Infinity, null, "724959", Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(evaluate(key, amount), false, `${key}: ${amount}`);
    }
    assert.equal(evaluate(key, 0), true);
    assert.equal(evaluate(key, Number.MAX_SAFE_INTEGER), true);
  }
  assert.equal(evaluate("salesRewardBase", 0.5), true);
  assert.equal(evaluate("salesRewardBase", 1_208_264.5), true);
  assert.equal(evaluate("salesReward", 724_959.9), false);
  assert.equal(evaluate("salesReward", 0.5), false);
});
}

test("売上報酬のversionゲートは2.50.1の境界と将来のsemverを正しく判定する", () => {
  const reward = databaseRules.accountingMonthSnapshots.$month.$revision.castRewards.$index;
  const patterns = ["salesRewardBase", "salesReward"].map((key) => {
    const matches = [...reward[key][".validate"].matchAll(/\.matches\(\/(.+?)\/\)/g)];
    assert.equal(matches.length, 1);
    return new RegExp(matches[0][1]);
  });
  assert.equal(patterns[0].source, patterns[1].source);
  for (let major = 0; major < 15; major += 1) {
    for (let minor = 0; minor < 150; minor += 1) {
      for (let patch = 0; patch < 15; patch += 1) {
        const version = `${major}.${minor}.${patch}`;
        const expected = major > 2 || (major === 2 && (minor > 50 || (minor === 50 && patch >= 1)));
        assert.equal(patterns[0].test(version), expected, version);
      }
    }
  }
});

test("本番・devの旧schema/旧版と他環境では従来の10円制約と同値を維持する", () => {
  const reward = databaseRules.accountingMonthSnapshots.$month.$revision.castRewards.$index;
  const legacyRule = new Function("newData", "return newData.isNumber() && newData.val() >= 0 && newData.val() % 10 === 0;");
  const amounts = [-10, -1, 0, 0.5, 1500, 1503, 1503.5, 724950, 724959, 1_208_264.5,
    Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, 9_007_199_254_741_000, NaN, Infinity, null, "1500"];
  for (const key of ["salesRewardBase", "salesReward"]) {
    const permitted = new Function("newData", "$workspace", `return (${reward[key][".validate"]});`);
    for (const workspace of ["accounting-dev", "accounting", "another-workspace"]) {
      for (const schemaVersion of [undefined, 2, 3]) {
        for (const calculationVersion of [undefined, "2.13.1", "2.50.0", "2.50.1", "2.51.0", "3.0.0", "10.0.0", "invalid"]) {
          const newCalculation = ["accounting-dev", "accounting"].includes(workspace) && schemaVersion === 3
            && ["2.50.1", "2.51.0", "3.0.0", "10.0.0"].includes(calculationVersion);
          if (newCalculation) continue;
          for (const amount of amounts) {
            const node = valueNode(amount, schemaVersion, calculationVersion);
            assert.equal(permitted(node, workspace), legacyRule(node), `${workspace}/${key}/${schemaVersion}/${calculationVersion}/${amount}`);
          }
        }
      }
    }
  }
});

test("schema 3のキャスト・スタッフに営業日別時給明細を要求し各明細を1円単位で検証する", () => {
  const snapshot = databaseRules.accountingMonthSnapshots.$month.$revision;
  for (const row of [snapshot.castRewards.$index, snapshot.staffPayroll.$index]) {
    assert.match(row[".validate"], /schemaVersion'\)\.val\(\) !== 3 \|\|/);
    assert.match(row[".validate"], /hourlyByDay'\)\.hasChildren\(\)/);
    assert.equal(row.hourlyByDay[".validate"], "newData.hasChildren()");
    const rule = row.hourlyByDay.$dayIndex[".validate"];
    const permitted = new Function("newData", "$dayIndex", "$month", `return (${rule});`);
    const check = (value, index = "0") => permitted(valueNode(value, 3), { matches: (pattern) => pattern.test(index) }, "2026-09");
    const day = { businessDate: "2026-09-09", hours: 1.25, amount: 1503 };
    assert.equal(check(day), true);
    assert.equal(check({ ...day, amount: 1503.75 }), false);
    assert.equal(check({ ...day, amount: -1 }), false);
    assert.equal(check({ ...day, amount: Number.MAX_SAFE_INTEGER + 1 }), false);
    assert.equal(check({ ...day, hours: 1.1 }), false);
    assert.equal(check({ ...day, businessDate: "2026-08-09" }), false);
    assert.equal(check({ ...day, businessDate: "2026-09-32" }), false);
    assert.equal(check({ businessDate: day.businessDate, hours: day.hours }), false);
    assert.equal(check(day, "-1"), false);
    assert.equal(check(day, "01"), false);
  }
  assert.match(snapshot.staffPayroll.$index[".validate"], /hourly'\)\.val\(\) % 1 === 0/);
});
