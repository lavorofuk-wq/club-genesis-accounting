import { get, onValue, serverTimestamp, update, ref, query, orderByChild, equalTo } from "firebase/database";
import type { User } from "firebase/auth";
import { database, rootRef } from "./client";
import { readOneShotValue } from "./one-shot-value";
import { runReadyTransaction } from "./ready-transaction";
import { readWorkAllowanceClosings } from "./work-allowance-sources";
import { assertCurrentClientRelease } from "../client-release";
import { secureRandomUUID } from "../crypto-compat";
import { existingClosingSubmissionMessage } from "@/domain/daily-edit-source";
import {
  bottleBackAmountFromPosItem,
  compareIntroducerMonthEventEffectiveOrder,
  hoursBetweenQuarter,
  invalidTrialBeautyExpensesForRows,
  isUnapprovedClosingStatus,
  isStaffHireDateAfterTrial,
  japanMonthFromTimestamp,
  normalizeDailyClosing,
  mergeReconciledDailyCastInputs,
  normalizeMonthlyAdjustments,
  parsePosClosingV3,
  posSubmissionClaimKey,
  posItemOccurrenceKey,
  splitItemBackPerTarget,
} from "@/domain/gms";
import {
  buildMonthlySnapshot,
  calculateMonthlyAccounting,
  canFinalizeMonthlyAccounting,
  monthlySourceFingerprint,
  normalizeIntroducerDeletionCommit,
  normalizeIntroducerMonthEvent,
  normalizeMonthlyAccountingSnapshot,
} from "@/domain/month-accounting";
import type {
  CastAccountingInput,
  CastRecord,
  DailyClosing,
  DriverRecord,
  IntroducerDeletionCommit,
  IntroducerMonthEvent,
  IntroducerRecord,
  LiquorRecord,
  MonthlyAdjustments,
  Role,
  StaffRecord,
  WorkspaceData as DomainWorkspaceData
} from "@/domain/gms";
import type {
  AccountingMonthState,
  AccountingWorkspaceData,
  IntroducerEntryEvent,
  MonthlyAccountingSnapshot,
} from "@/domain/month-accounting";
import {
  validateCastPaySetting,
  validateDriverPaySetting,
  validateStaffMonthlyPaySetting,
} from "@/domain/master-pay-validation";
import { staffMonthlyRates } from "@/domain/staff-rates";
import { normalizeDailyEmployeePayments } from "@/domain/employee-payments";
import { validateAccountingExpenseInputs, validateConsumptionTaxRate } from "@/domain/accounting-expenses";
import { castAccountingAttendanceSources, castAccountingInputTotals, normalizeCastAccountingInputs } from "@/domain/cast-accounting-inputs";
import { castHasApprovedRegularWork, castHasApprovedWork, castIntroducerOverrideForMonth, isCastMonth } from "@/domain/cast-monthly";
import { castsForIntroducerDeletion, resolveEntryPlan, setDepartureOnPlan, type EntryPlanEdit, type PlanStates } from "@/domain/entry-installments";
import { hasTrialDay, latestTrialDate, trialRateOnDate } from "@/domain/trial-days";
import { newTrialId, trialConflict } from "@/domain/trial-registration";
import { buildCastSalesRankingRoster, normalizeCastSalesRankingRoster } from "@/domain/cast-sales-ranking";
import type { TransportSettings, TransportMonth } from "@/domain/transport";
import { isCastTransportAmount, normalizeTransportSettings, normalizeTransportMonth, transportCastDays, transportAttendance, transportUnresolvedLegacyInputs } from "@/domain/transport";
import { beautyAttendance, beautyCastDays, normalizeBeautyMonth } from "@/domain/beauty-allowance";
import { assertCashLedgerChange, cashDayIssues, cashFundingIssues, cashLedgerIssues, sameCashReconciliation } from "@/domain/cash-funding";

export type WorkspaceData = AccountingWorkspaceData;
export type ClosingRevision = Pick<DailyClosing, "businessDate" | "updatedAt" | "checksum" | "submissionId">;
export type IntroducerDeletionLinkedCastRevision = Pick<CastRecord, "id" | "updatedAt">;

export type CashRevision = {
  schema: 1;
  dailyId: string;
  businessDate: string;
  operationId: string;
  cashManagementToken: string;
  beforeCash: DailyClosing["cash"];
  beforeRecordJson: string;
  beforeUpdatedAt: string;
  beforeStatus: DailyClosing["status"];
  actor: string;
  shopOperatorUid?: string;
  createdAtMs: number;
  reason: string;
};

export function introducerDeletionLinkedCastSignature(rows: IntroducerDeletionLinkedCastRevision[]) {
  return rows.map((cast) => `${cast.id}\u0000${cast.updatedAt}`).sort().join("\u0001");
}

const emptyData: AccountingWorkspaceData = {
  casts: [], staff: [], drivers: [], introducers: [], liquor: [], closings: [], adjustments: [], cashFloat: 200000,
  archivedCasts: [], archivedStaff: [], introducerEntryEvents: [], introducerDeletionCommits: [], introducerMonthEvents: [], monthStates: [], monthSnapshots: [],
};

type AccountingFinalizeLock = {
  operationId: string;
  owner: string;
  month: string;
  acquiredAt: number;
  expiresAt: number;
};
const ACCOUNTING_FINALIZE_LOCK_TTL_MS = 10 * 60 * 1000;

type IntroducerDeletionLock = {
  token: string;
  owner: string;
  /** Firebaseがロック確定時に採番した削除操作の基準時刻。 */
  acquiredAtMs: number;
  expiresAt: number;
};
const INTRODUCER_DELETION_LOCK_TTL_MS = 120_000;

type DailyClosingDeletionLock = ClosingRevision & {
  id: string;
  month: string;
  claimKey: string;
  token: string;
  owner: string;
  acquiredAtMs: number;
  expiresAt: number;
  cashManagementToken: string;
};
const DAILY_CLOSING_DELETION_LOCK_TTL_MS = 120_000;

type CashManagementLock = {
  id: string;
  operation: "submit" | "delete" | "approve" | "cancelCastConversion" | "removeTrialDay";
  month?: string;
  token: string;
  owner: string;
  acquiredAtMs: number;
  expiresAt: number;
};
const CASH_MANAGEMENT_LOCK_TTL_MS = 120_000;

type ConversionLock = {
  operationId: string;
  token: string;
  owner: string;
  expiresAt: number;
};
type ConversionLockCarrier = { conversionLock?: ConversionLock };
type ConversionLockHandle<T> = ConversionLock & { path: string; record: T };
const CONVERSION_LOCK_TTL_MS = 120_000;

const asArray = <T extends { id: string }>(value: unknown): T[] => {
  if (!value || typeof value !== "object") return [];
  // 保存データ内に旧版由来のidが残っていても、FirebaseのパスIDを正とする。
  return Object.entries(value as Record<string, Omit<T, "id">>).map(([id, row]) => ({ ...row, id } as T));
};
const clean = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const now = () => new Date().toISOString();
const serverOrderTimestamp = () => serverTimestamp() as unknown as number;
const JAPAN_UTC_OFFSET_MS = 9 * 60 * 60 * 1000;
const INTRODUCER_MONTH_BOUNDARY_GUARD_MS = 5 * 60 * 1000;
async function firebaseServerNow() {
  // `.info` はRealtime Databaseのストリーミング専用パスで、SDKの get() は
  // RESTフォールバック時に "Invalid token in path" となる。one-shot listenerで読む。
  const rawOffset = await readOneShotValue<unknown>((resolve, reject) => onValue(
    ref(database, ".info/serverTimeOffset"),
    (snapshot) => resolve(snapshot.val()),
    reject,
    { onlyOnce: true },
  ));
  if (typeof rawOffset !== "number" || !Number.isFinite(rawOffset)) {
    throw new Error("Firebaseサーバー時刻を確認できませんでした。通信状態を確認してからやり直してください。");
  }
  const milliseconds = Date.now() + rawOffset;
  return { milliseconds, timestamp: new Date(milliseconds).toISOString() };
}
function millisecondsUntilNextJapanMonth(milliseconds: number) {
  const japan = new Date(milliseconds + JAPAN_UTC_OFFSET_MS);
  const nextMonthUtc = Date.UTC(japan.getUTCFullYear(), japan.getUTCMonth() + 1, 1) - JAPAN_UTC_OFFSET_MS;
  return nextMonthUtc - milliseconds;
}
function assertIntroducerMonthBoundarySafe(milliseconds: number, guardMs = INTRODUCER_MONTH_BOUNDARY_GUARD_MS) {
  if (millisecondsUntilNextJapanMonth(milliseconds) <= guardMs) {
    throw new Error("月末の境界時刻に近いため、紹介者条件を安全に保存できません。翌月になってからもう一度実行してください。");
  }
}
const nextEventTimestamp = (candidate: string, previous?: string) => {
  if (!previous || candidate > previous) return candidate;
  const previousTime = Date.parse(previous);
  return Number.isFinite(previousTime) ? new Date(previousTime + 1).toISOString() : candidate;
};
const entityId = (prefix: string) => `${prefix}_${secureRandomUUID().replaceAll("-", "")}`;
const validDate = (value: unknown) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};
const nonNegative = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const withoutId = <T extends { id?: string }>(value: T) => {
  const { id: _id, ...rest } = value;
  return rest;
};
const withoutInternalFields = <T extends { id?: string }>(value: T) => {
  const { id: _id, conversionLock: _conversionLock, ...rest } = value as T & ConversionLockCarrier;
  return rest;
};
const assertFresh = (existing: { updatedAt?: string } | null, expectedUpdatedAt?: string) => {
  if (existing && (!expectedUpdatedAt || existing.updatedAt !== expectedUpdatedAt)) {
    throw new Error("別の端末で更新されています。最新データを読み込んでからやり直してください。");
  }
};
const assertConversionUnlocked = (value: ConversionLockCarrier | null | undefined, operationId = "") => {
  const lock = value?.conversionLock;
  if (lock && Number(lock.expiresAt || 0) > Date.now() && lock.operationId !== operationId) {
    throw new Error("このデータは別の端末で在籍化処理中です。少し待ってから最新データを読み込んでください。");
  }
};
const assertClosingRevision = (existing: DailyClosing, expected: ClosingRevision) => {
  if (existing.businessDate !== expected.businessDate || existing.updatedAt !== expected.updatedAt || existing.checksum !== expected.checksum || existing.submissionId !== expected.submissionId) {
    throw new Error("店舗データが更新されています。最新データを読み込み、内容を再確認してください。");
  }
};
const claimKey = (...parts: unknown[]) => parts.map((part) =>
  encodeURIComponent(String(part ?? "").normalize("NFKC").trim().toLocaleLowerCase("ja")).replaceAll(".", "%2E"),
).join("~");

type ClaimValue = string | { id: string; state: "pending" | "committed"; token?: string; expiresAt?: number };
type ClaimHandle = { path: string; key: string; id: string; token: string; created: boolean };
const CLAIM_PENDING_TTL_MS = 120_000;

async function acquireIntroducerDeletionLock(introducerId: string, user: User): Promise<IntroducerDeletionLock> {
  const serverClock = await firebaseServerNow();
  const pendingLock: IntroducerDeletionLock = {
    token: secureRandomUUID(),
    owner: user.uid,
    acquiredAtMs: serverOrderTimestamp(),
    expiresAt: serverClock.milliseconds + INTRODUCER_DELETION_LOCK_TTL_MS,
  };
  const lockRef = rootRef(`introducerDeletionLocks/${introducerId}`);
  const result = await runReadyTransaction(lockRef, (current) => {
    const existing = current as IntroducerDeletionLock | null;
    if (existing && Number(existing.expiresAt || 0) > serverClock.milliseconds) {
      throw new Error("この紹介者は別の端末で削除確認中です。少し待ってから最新データを読み込んでください。");
    }
    return pendingLock;
  }, { applyLocally: false });
  const lockError = "紹介者削除のサーバー時刻と操作権を確認できませんでした。最新データを読み込んでやり直してください。";
  if (!result.committed) throw new Error(lockError);
  try {
    // transaction の snapshot に含まれる serverTimestamp は端末での推定値。
    // 削除月と削除記録には、Firebase の検証に使うロックの確定値を使用する。
    const [snapshot, clock] = await Promise.all([get(lockRef), firebaseServerNow()]);
    const stored = snapshot.val() as IntroducerDeletionLock | null;
    if (!stored || stored.token !== pendingLock.token || stored.owner !== pendingLock.owner
      || !Number.isSafeInteger(stored.acquiredAtMs) || stored.acquiredAtMs <= 0
      || stored.expiresAt !== pendingLock.expiresAt || stored.expiresAt <= stored.acquiredAtMs
      || stored.expiresAt <= clock.milliseconds) throw new Error(lockError);
    return stored;
  } catch (error) {
    // 別端末のロックに変わっていれば解除しない。
    await releaseIntroducerDeletionLock(introducerId, pendingLock).catch(() => undefined);
    throw error;
  }
}

async function releaseIntroducerDeletionLock(introducerId: string, lock: IntroducerDeletionLock) {
  await runReadyTransaction(rootRef(`introducerDeletionLocks/${introducerId}`), (current) => {
    const existing = current as IntroducerDeletionLock | null;
    if (!existing || existing.owner !== lock.owner || existing.token !== lock.token) return;
    return null;
  }, { applyLocally: false });
}

function claimId(value: unknown) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string") return (value as { id: string }).id;
  return "";
}

class ClaimConflictError extends Error {
  constructor(readonly ownerId: string) {
    super("同じ内容のデータがすでに登録されています。");
  }
}

async function acquireClaim(path: string, key: string, id: string): Promise<ClaimHandle> {
  const token = secureRandomUUID();
  const expiresAt = Date.now() + CLAIM_PENDING_TTL_MS;
  let created = false;
  await runReadyTransaction(rootRef(`${path}/${key}`), (current) => {
    const stored = current as ClaimValue | null;
    if (stored && typeof stored !== "string" && stored.state === "pending" && Number(stored.expiresAt || 0) <= Date.now()) {
      created = true;
      return { id, state: "pending", token, expiresAt };
    }
    const ownerId = claimId(stored);
    if (ownerId && ownerId !== id) throw new ClaimConflictError(ownerId);
    if (typeof stored === "string" || (stored && stored.state === "committed")) {
      created = false;
      return current;
    }
    if (stored?.state === "pending" && stored.token !== token && Number(stored.expiresAt || 0) > Date.now()) {
      throw new Error("同じデータを別の処理で更新中です。少し待ってから最新データを読み込んでください。");
    }
    created = true;
    return { id, state: "pending", token, expiresAt };
  }, { applyLocally: false });
  return { path, key, id, token, created };
}

async function commitClaim(handle: ClaimHandle) {
  if (!handle.created) return;
  await runReadyTransaction(rootRef(`${handle.path}/${handle.key}`), (current) => {
    const stored = current as ClaimValue | null;
    if (!stored || typeof stored === "string" || stored.id !== handle.id || stored.state !== "pending" || stored.token !== handle.token) {
      throw new Error("重複防止情報が別の処理で更新されています。最新データを読み込んでください。");
    }
    return { id: handle.id, state: "committed" };
  }, { applyLocally: false });
}

async function commitClaimAfterEntitySaved(handle: ClaimHandle, entityLabel: string) {
  if (!handle.created) return;
  const isCommitted = async () => {
    const stored = (await get(rootRef(`${handle.path}/${handle.key}`))).val() as ClaimValue | null;
    return typeof stored === "string"
      ? stored === handle.id
      : Boolean(stored && stored.id === handle.id && stored.state === "committed");
  };
  try {
    await commitClaim(handle);
    return;
  } catch {
    if (await isCommitted().catch(() => false)) return;
  }
  try {
    await commitClaim(handle);
    return;
  } catch {
    if (await isCommitted().catch(() => false)) return;
  }
  throw new Error(`${entityLabel}本体は保存されましたが、重複防止情報を確定できませんでした。通信状態を確認し、最新データを読み込んでから同じデータを保存し直してください。`);
}

async function releasePendingClaim(handle: ClaimHandle) {
  if (!handle.created) return;
  await runReadyTransaction(rootRef(`${handle.path}/${handle.key}`), (current) => {
    const stored = current as ClaimValue | null;
    return stored && typeof stored !== "string" && stored.id === handle.id && stored.state === "pending" && stored.token === handle.token
      ? null
      : current;
  }, { applyLocally: false });
}

async function releaseClaim(path: string, key: string, id: string) {
  await runReadyTransaction(rootRef(`${path}/${key}`), (current) => claimId(current) === id ? null : current, { applyLocally: false });
}

async function acquireCastNameClaim(key: string, id: string): Promise<ClaimHandle> {
  const path = "castNameClaims";
  try {
    return await acquireClaim(path, key, id);
  } catch (error) {
    if (!(error instanceof ClaimConflictError)) throw error;
    const owner = (await get(rootRef(`casts/${error.ownerId}`))).val() as CastRecord | null;
    if (!owner?.entryCancelledAt || !owner.deletedAt) throw error;
    // 取消保存後の通信断で残った、取消済み在籍IDの名義だけを回収する。
    await releaseClaim(path, key, error.ownerId);
    return acquireClaim(path, key, id);
  }
}

async function releaseClaimAfterEntitySaved(path: string, key: string, id: string, entityLabel: string) {
  const isReleased = async () => claimId((await get(rootRef(`${path}/${key}`))).val()) !== id;
  try {
    await releaseClaim(path, key, id);
    return;
  } catch {
    if (await isReleased().catch(() => false)) return;
  }
  try {
    await releaseClaim(path, key, id);
    return;
  } catch {
    if (await isReleased().catch(() => false)) return;
  }
  throw new Error(`${entityLabel}本体は更新されましたが、旧い重複防止情報を解放できませんでした。通信状態を確認し、管理者へ連絡してください。`);
}

async function acquireDailyClosingDeletionLock(
  id: string,
  expected: ClosingRevision,
  user: User,
  cashLock: CashManagementLock,
): Promise<DailyClosingDeletionLock> {
  const serverClock = await firebaseServerNow();
  const pending: DailyClosingDeletionLock = {
    id,
    ...expected,
    month: expected.businessDate.slice(0, 7),
    claimKey: posSubmissionClaimKey(expected.checksum),
    token: secureRandomUUID(),
    owner: user.uid,
    cashManagementToken: cashLock.token,
    acquiredAtMs: serverOrderTimestamp(),
    expiresAt: serverClock.milliseconds + DAILY_CLOSING_DELETION_LOCK_TTL_MS,
  };
  const result = await runReadyTransaction(rootRef("dailyClosingDeletionLock"), (current) => {
    const existing = current as DailyClosingDeletionLock | null;
    if (existing && Number(existing.expiresAt || 0) > serverClock.milliseconds) {
      throw new Error("別の端末で送信済みデータを削除中です。完了後に最新データを読み込んでください。");
    }
    return pending;
  }, { applyLocally: false });
  const stored = result.snapshot.val() as DailyClosingDeletionLock | null;
  if (!result.committed || !stored || !Number.isSafeInteger(stored.acquiredAtMs)
    || stored.id !== id || stored.token !== pending.token || stored.owner !== user.uid) {
    throw new Error("送信済みデータの削除ロックを取得できませんでした。最新データを読み込んでやり直してください。");
  }
  return stored;
}

async function acquireCashManagementLock(id: string, operation: CashManagementLock["operation"], user: User, month?: string) {
  const serverClock = await firebaseServerNow();
  const pending: CashManagementLock = {
    id, operation, token: secureRandomUUID(), owner: user.uid,
    ...(month ? { month } : {}),
    acquiredAtMs: serverOrderTimestamp(),
    expiresAt: serverClock.milliseconds + CASH_MANAGEMENT_LOCK_TTL_MS,
  };
  const result = await runReadyTransaction(rootRef("cashManagementLock"), (current) => {
    const existing = current as CashManagementLock | null;
    if (existing && existing.expiresAt > serverClock.milliseconds) {
      throw new Error("別の端末で現金データを送信・削除しています。完了後に最新データを読み込んでください。");
    }
    return pending;
  }, { applyLocally: false });
  const stored = result.snapshot.val() as CashManagementLock | null;
  if (!result.committed || !stored || stored.token !== pending.token || stored.owner !== user.uid
    || stored.id !== id || stored.operation !== operation || stored.month !== month || !Number.isSafeInteger(stored.acquiredAtMs)) {
    throw new Error("現金データの更新ロックを取得できませんでした。最新データを読み込んでやり直してください。");
  }
  return stored;
}

async function releaseCashManagementLock(lock: CashManagementLock) {
  await runReadyTransaction(rootRef("cashManagementLock"), (current) => {
    const existing = current as CashManagementLock | null;
    // 期限切れ後に別処理が取得したロックには触れない。
    if (!existing || existing.token !== lock.token || existing.owner !== lock.owner) return;
    return null;
  }, { applyLocally: false });
}

async function assertCashManagementLockOwned(lock: CashManagementLock) {
  const [snapshot, serverClock] = await Promise.all([get(rootRef("cashManagementLock")), firebaseServerNow()]);
  const existing = snapshot.val() as CashManagementLock | null;
  if (!existing || existing.token !== lock.token || existing.owner !== lock.owner
    || existing.id !== lock.id || existing.operation !== lock.operation || existing.month !== lock.month
    || existing.expiresAt <= serverClock.milliseconds) {
    throw new Error("現金データの更新ロックが期限切れまたは更新済みです。最新データを読み込み、現金を再確認してください。");
  }
}

class AmbiguousCashRevisionWriteError extends Error {}

function oldRecordForCashRevision(before: DailyClosing) {
  // 過去版の全文を保存するが、監査本文を重ねて埋め込まない。
  const { cashRevisions: _revisions, beforeRecordJson: _nestedRecord, ...record } = before as DailyClosing & {
    cashRevisions?: unknown; beforeRecordJson?: unknown;
  };
  return JSON.stringify(record);
}

async function applyCashRevisionAtomically(id: string, stored: Record<string, unknown>, revision: CashRevision) {
  const revisionPath = `cashRevisions/${id}/${revision.operationId}`;
  const plan = clean({ [`history/${id}`]: stored, [revisionPath]: revision });
  try {
    await update(rootRef(), plan);
  } catch (writeError) {
    try {
      const [historySnapshot, revisionSnapshot] = await Promise.all([
        get(rootRef(`history/${id}`)), get(rootRef(revisionPath)),
      ]);
      const history = historySnapshot.val() as (DailyClosing & { cashManagementToken?: string }) | null;
      const savedRevision = revisionSnapshot.val() as CashRevision | null;
      if (history?.cashRevisionId === revision.operationId && history.previousUpdatedAt === revision.beforeUpdatedAt
        && history.cashManagementToken === revision.cashManagementToken
        && savedRevision?.operationId === revision.operationId && savedRevision.dailyId === id
        && savedRevision.cashManagementToken === revision.cashManagementToken
        && savedRevision.beforeUpdatedAt === revision.beforeUpdatedAt && savedRevision.beforeRecordJson === revision.beforeRecordJson) return;
      if (savedRevision) {
        throw new AmbiguousCashRevisionWriteError("現金改訂履歴は存在しますが、日次本体との対応を確認できません。再送せず最新データを読み込み、管理者へ連絡してください。");
      }
    } catch (readError) {
      if (readError instanceof AmbiguousCashRevisionWriteError) throw readError;
      throw new AmbiguousCashRevisionWriteError("日次と現金改訂履歴の保存結果を確認できません。通信状態を確認し、再送前に最新データを読み込んでください。");
    }
    throw writeError;
  }
}

async function releaseDailyClosingDeletionLock(lock: DailyClosingDeletionLock) {
  await runReadyTransaction(rootRef("dailyClosingDeletionLock"), (current) => {
    const existing = current as DailyClosingDeletionLock | null;
    if (!existing || existing.id !== lock.id || existing.token !== lock.token || existing.owner !== lock.owner) return;
    return null;
  }, { applyLocally: false });
}

async function dailyClosingDeletionPlanApplied(lock: DailyClosingDeletionLock) {
  const legacyClaimKey = claimKey(lock.submissionId, lock.checksum);
  const claimKeys = [...new Set([lock.claimKey, legacyClaimKey])];
  const [historySnapshot, lockSnapshot, ...claimSnapshots] = await Promise.all([
    get(rootRef(`history/${lock.id}`)),
    get(rootRef("dailyClosingDeletionLock")),
    ...claimKeys.map((key) => get(rootRef(`posSubmissionClaims/${key}`))),
  ]);
  const storedLock = lockSnapshot.val() as DailyClosingDeletionLock | null;
  return !historySnapshot.exists()
    && claimSnapshots.every((snapshot) => claimId(snapshot.val()) !== lock.id)
    && (!storedLock || storedLock.id !== lock.id || storedLock.token !== lock.token);
}

async function applyDailyClosingDeletionPlan(lock: DailyClosingDeletionLock) {
  const legacyClaimKey = claimKey(lock.submissionId, lock.checksum);
  const plan: Record<string, null> = {
    [`history/${lock.id}`]: null,
    [`posSubmissionClaims/${lock.claimKey}`]: null,
    dailyClosingDeletionLock: null,
  };
  if (legacyClaimKey !== lock.claimKey) plan[`posSubmissionClaims/${legacyClaimKey}`] = null;
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await update(rootRef(), plan);
      return;
    } catch (error) {
      lastError = error;
      if (await dailyClosingDeletionPlanApplied(lock).catch(() => false)) return;
    }
  }
  throw lastError;
}

function claimAcquisitionError(error: unknown, duplicateMessage: string) {
  const message = error instanceof Error ? error.message : String(error || "");
  const code = String((error as { code?: unknown } | null)?.code || "");
  if (message.includes("同じ内容のデータがすでに登録されています")) return new Error(duplicateMessage);
  if (message.includes("同じデータを別の処理で更新中です")) return new Error(message);
  if (/permission.?denied/i.test(`${code} ${message}`)) {
    return new Error("重複防止情報へのアクセスが拒否されました。Firebaseの権限設定を確認してください。");
  }
  return new Error("重複防止情報を確認できませんでした。通信状態を確認し、最新データを読み込んでからやり直してください。");
}

async function acquireConversionLock<T extends { status: string; updatedAt?: string }>(
  path: string,
  expectedUpdatedAt: string | undefined,
  convertedId: (value: T) => string | undefined,
  missingMessage: string,
  user: User,
): Promise<ConversionLockHandle<T>> {
  const operationId = secureRandomUUID();
  const token = secureRandomUUID();
  const expiresAt = Date.now() + CONVERSION_LOCK_TTL_MS;
  const result = await runReadyTransaction(rootRef(path), (current) => {
    const row = current as (T & ConversionLockCarrier) | null;
    if (!row || row.status !== "trial") throw new Error(missingMessage);
    if (convertedId(row)) throw new Error("この体入データはすでに在籍登録されています。");
    assertFresh(row, expectedUpdatedAt);
    assertConversionUnlocked(row, operationId);
    return clean({ ...row, conversionLock: { operationId, token, owner: user.uid, expiresAt } });
  }, { applyLocally: false });
  if (!result.committed) throw new Error("在籍化処理を開始できませんでした。最新データを読み込んでください。");
  return {
    operationId,
    token,
    owner: user.uid,
    expiresAt,
    path,
    record: result.snapshot.val() as T,
  };
}

async function assertConversionLockOwned<T>(handle: ConversionLockHandle<T>) {
  const row = (await get(rootRef(handle.path))).val() as ConversionLockCarrier | null;
  const lock = row?.conversionLock;
  if (!lock || lock.operationId !== handle.operationId || lock.token !== handle.token
    || lock.owner !== handle.owner || Number(lock.expiresAt || 0) <= Date.now()) {
    throw new Error("在籍化処理の排他情報が失われました。最新データを読み込んでやり直してください。");
  }
}

async function releaseConversionLock<T>(handle: ConversionLockHandle<T>) {
  await runReadyTransaction(rootRef(handle.path), (current) => {
    if (!current || typeof current !== "object") return current;
    const row = current as Record<string, unknown> & ConversionLockCarrier;
    const lock = row.conversionLock;
    if (!lock || lock.operationId !== handle.operationId || lock.token !== handle.token || lock.owner !== handle.owner) return current;
    const next = { ...row };
    delete next.conversionLock;
    return clean(next);
  }, { applyLocally: false });
}

function validateDailyClosingForSubmission(value: DailyClosing, before: DailyClosing | null = null) {
  const require = (condition: unknown, message: string) => {
    if (!condition) throw new Error(message);
  };
  const money = (amount: unknown) => typeof amount === "number" && Number.isFinite(amount) && amount >= 0;
  const safeBackAmount = (amount: unknown) => Number.isSafeInteger(amount) && Number(amount) >= 0 && Number(amount) % 10 === 0;
  const unique = (values: string[]) => new Set(values).size === values.length;
  require(validDate(value.businessDate), "営業日が正しくありません。");
  require(value.posSnapshot && value.posSnapshot.businessDate === value.businessDate, "POS原本と営業日が一致しません。");
  require(value.posSnapshot?.submissionId === value.submissionId && value.posSnapshot?.checksum === value.checksum, "POS原本の識別情報が一致しません。");
  require(Array.isArray(value.casts) && Array.isArray(value.staffWork) && Array.isArray(value.drivers) && Array.isArray(value.expenses), "店舗入力データが不完全です。");
  require(unique(value.casts.map((row) => row.posCastId)), "同じキャストの店舗データが重複しています。");
  require(unique(value.staffWork.map((row) => row.staffId)), "同じスタッフの勤務データが重複しています。");
  require(unique(value.drivers.map((row) => row.driverId)), "同じドライバーの勤務データが重複しています。");
  require(money(value.sales.totalSales) && money(value.sales.cashSales) && money(value.sales.cardSales), "売上金額が正しくありません。");
  require(value.sales.cashSales + value.sales.cardSales === value.sales.totalSales, "現金売上とカード売上の合計が総売上と一致しません。");
  require(value.sales.totalSales === value.posSnapshot.sales.totalSales
    && value.sales.cashSales === value.posSnapshot.sales.cashSales
    && value.sales.cardSales === value.posSnapshot.sales.cardSales,
  "店舗売上がPOS原本と一致しません。JSONを再取込してください。");
  require(value.customers.groupCount === value.posSnapshot.customers.groupCount
    && value.customers.totalCustomers === value.posSnapshot.customers.totalCustomers,
  "来客数がPOS原本と一致しません。JSONを再取込してください。");
  require(value.nominations.honShimeiCount === value.posSnapshot.nominations.honShimeiCount
    && value.nominations.jonaiCount === value.posSnapshot.nominations.jonaiCount,
  "指名本数がPOS原本と一致しません。JSONを再取込してください。");
  const posItems = new Map(value.posSnapshot.transactions.flatMap((transaction) =>
    transaction.items.map((item, itemIndex) => [
      posItemOccurrenceKey(transaction, itemIndex),
      { item },
    ] as const)));
  const castPosIds = new Set(value.casts.map((row) => row.posCastId));
  const pairKey = (posCastId: string, sourceKey: string) => JSON.stringify([posCastId, sourceKey]);
  const expectedBottlePairs = new Set<string>();
  const expectedDrinkPairs = new Set<string>();
  value.posSnapshot.transactions.forEach((transaction) => transaction.items.forEach((item, itemIndex) => {
    const sourceKey = posItemOccurrenceKey(transaction, itemIndex);
    const expected = item.category === "castDrink"
      ? expectedDrinkPairs
      : (item.category === "champagneWine" || item.category === "keepBottle") && item.price * item.quantity > 0
        ? expectedBottlePairs
        : undefined;
    if (!expected) return;
    item.backTargetCastIds
      .filter((posCastId) => castPosIds.has(posCastId))
      .forEach((posCastId) => expected.add(pairKey(posCastId, sourceKey)));
  }));
  const actualBottlePairs = new Set<string>();
  const actualDrinkPairs = new Set<string>();
  const bottleAllocationBySource = new Map<string, { salesAmount: number; costAmount: number; backAmount: number }>();
  const drinkAllocationBySource = new Map<string, { salesAmount: number; backAmount: number }>();
  const workByPosId = new Map(value.posSnapshot.castWork.map((work) => [work.castId, work]));
  // regularは派遣指定できないため必ず日次キャスト行が必要。trialの行なしは正規の派遣指定になり得る。
  require(value.posSnapshot.castWork
    .filter((work) => work.castType === "regular")
    .every((work) => castPosIds.has(work.castId)), "POS原本の在籍キャスト勤務が店舗データから欠落しています。JSONを再取込してください。");
  const previousClosing = before ? normalizeDailyClosing(before) : null;
  const preservedTransport = mergeReconciledDailyCastInputs(previousClosing?.casts || [],
    value.casts.map((row) => ({ ...row, transportFee: 0 })), previousClosing?.posSnapshot).rows;
  const preservedBeauty = mergeReconciledDailyCastInputs(previousClosing?.casts || [],
    value.casts.map((row) => ({ ...row, beautyAllowance: 0 })), previousClosing?.posSnapshot).rows;
  value.casts.forEach((row, rowIndex) => {
    require(!("accountingCorrection" in row), `${row.name}に現在は使用できない編集情報が含まれています。店舗の送信済みデータから再編集してください。`);
    require((row.kind === "regular" || row.kind === "trial") && Boolean(row.masterId) && Boolean(row.posCastId) && Boolean(row.name), "キャストデータの識別情報が正しくありません。");
    const sourceWork = workByPosId.get(row.posCastId);
    require(Boolean(sourceWork) && sourceWork!.castType === row.kind && sourceWork!.castName === row.name, `${row.name}の勤務区分がPOS原本と一致しません。JSONを再取込してください。`);
    require(money(row.hours) && row.hours > 0 && Number.isInteger(row.hours * 4), `${row.name}の勤務時間が15分単位ではありません。`);
    require(row.trialRateCorrected === undefined || (row.kind === "trial" && row.trialRateCorrected === true
      && Number.isSafeInteger(row.hourlyRate) && row.hourlyRate > 0), `${row.name}の体入時給の訂正内容が正しくありません。`);
    [row.hourlyRate, row.honShimeiCount, row.banaiShimeiCount, row.dohanCount, row.dohanBack,
      row.honShimeiSales, row.jonaiExtensionSales, row.drinkSales, row.liquorCost, row.beautyAllowance,
      row.dailyPayment, row.advancePayment, row.transportFee].forEach((amount) => require(money(amount), `${row.name}に不正な金額または本数があります。`));
    require(row.honShimeiSales % 10 === 0 && row.jonaiExtensionSales % 10 === 0, `${row.name}の売上は10円単位で入力してください。`);
    require(row.dohanBack % 10 === 0, `${row.name}の同伴バックは10円単位で処理してください。`);
    if (row.kind === "trial") require(Number.isSafeInteger(row.dailyPayment), `${row.name}の体入即日支払いは1円単位で入力してください。`);
    require(row.transportFee % 500 === 0, `${row.name}の送迎代は500円単位で入力してください。`);
    const priorTransport = preservedTransport[rowIndex]?.transportFee || 0;
    // 初回送信では保存済み旧下書きの入力額を保持する。再送はサーバー原本と照合する。
    require(!before || row.transportFee === priorTransport, `${row.name}の送迎代は店舗作業の「送迎」から登録してください。旧日次の送迎代は変更できません。`);
    require(row.beautyAllowance === 0 || (row.kind === "regular" && row.beautyAllowance === 500), `${row.name}の美容室手当が正しくありません。`);
    require(!before || row.beautyAllowance === (preservedBeauty[rowIndex]?.beautyAllowance || 0), `${row.name}の美容室手当は店舗作業の「美容室手当」から登録してください。旧日次の美容室手当は変更できません。`);
    require(Array.isArray(row.bottles), `${row.name}のボトル明細が不完全です。`);
    require(unique(row.bottles.map((bottle) => bottle.sourceKey || "")), `${row.name}のボトル明細に同じPOS商品が重複しています。JSONを再取込してください。`);
    row.bottles.forEach((bottle) => {
      require(Boolean(bottle.itemId) && Boolean(bottle.name) && money(bottle.quantity) && bottle.quantity > 0, `${row.name}のボトル明細が正しくありません。`);
      require(money(bottle.salesAmount) && money(bottle.costAmount), `${row.name}のボトル金額が正しくありません。`);
      require(Boolean(bottle.sourceKey) && safeBackAmount(bottle.backAmount), `${row.name}のボトルバック額が10円単位ではありません。JSONを再取込してください。`);
      actualBottlePairs.add(pairKey(row.posCastId, bottle.sourceKey || ""));
      const source = posItems.get(bottle.sourceKey || "");
      require(Boolean(source) && (source!.item.category === "champagneWine" || source!.item.category === "keepBottle")
        && source!.item.category === bottle.kind
        && source!.item.itemId === bottle.itemId
        && source!.item.label === bottle.name
        && source!.item.quantity === bottle.quantity
        && source!.item.backTargetCastIds.includes(row.posCastId), `${row.name}のボトル明細がPOS原本と一致しません。JSONを再取込してください。`);
      const targetCount = source!.item.backTargetCastIds.length;
      require(Math.abs(bottle.salesAmount - source!.item.price * source!.item.quantity / targetCount) < 0.001, `${row.name}のボトル売上配賦がPOS原本と一致しません。JSONを再取込してください。`);
      const expectedBack = bottleBackAmountFromPosItem(source!.item, bottle, targetCount);
      require(bottle.backAmount === expectedBack, `${row.name}のボトルバック額がPOS原本と一致しません。JSONを再取込してください。`);
      const prior = bottleAllocationBySource.get(bottle.sourceKey!);
      require(!prior || (Math.abs(prior.salesAmount - bottle.salesAmount) < 0.001
        && Math.abs(prior.costAmount - bottle.costAmount) < 0.001
        && prior.backAmount === bottle.backAmount), `${bottle.name}の売上・原価・バックが対象キャストへ均等分配されていません。JSONを再取込してください。`);
      bottleAllocationBySource.set(bottle.sourceKey!, {
        salesAmount: bottle.salesAmount,
        costAmount: bottle.costAmount,
        backAmount: bottle.backAmount!,
      });
    });
    require(Array.isArray(row.drinkAllocations), `${row.name}のドリンク明細が不完全です。JSONを再取込してください。`);
    require(unique(row.drinkAllocations!.map((drink) => drink.sourceKey || "")), `${row.name}のドリンク明細に同じPOS商品が重複しています。JSONを再取込してください。`);
    row.drinkAllocations!.forEach((drink) => {
      require(Boolean(drink.itemId) && Boolean(drink.name) && money(drink.quantity) && drink.quantity > 0
        && money(drink.salesAmount), `${row.name}のドリンク明細が正しくありません。`);
      require(Boolean(drink.sourceKey) && safeBackAmount(drink.backAmount), `${row.name}のドリンクバック額が10円単位ではありません。JSONを再取込してください。`);
      actualDrinkPairs.add(pairKey(row.posCastId, drink.sourceKey || ""));
      const source = posItems.get(drink.sourceKey || "");
      require(Boolean(source) && source!.item.category === "castDrink"
        && source!.item.itemId === drink.itemId
        && source!.item.label === drink.name
        && source!.item.quantity === drink.quantity
        && source!.item.backTargetCastIds.includes(row.posCastId), `${row.name}のドリンク明細がPOS原本と一致しません。JSONを再取込してください。`);
      require(Math.abs(drink.salesAmount - source!.item.price * source!.item.quantity / source!.item.backTargetCastIds.length) < 0.001, `${row.name}のドリンク売上配賦がPOS原本と一致しません。JSONを再取込してください。`);
      const expectedBack = splitItemBackPerTarget(
        source!.item.price * source!.item.quantity,
        0.1,
        source!.item.backTargetCastIds.length,
      );
      require(drink.backAmount === expectedBack, `${row.name}のドリンクバック額がPOS原本と一致しません。JSONを再取込してください。`);
      const prior = drinkAllocationBySource.get(drink.sourceKey!);
      require(!prior || (Math.abs(prior.salesAmount - drink.salesAmount) < 0.001
        && prior.backAmount === drink.backAmount), `${drink.name}の売上・バックが対象キャストへ均等分配されていません。JSONを再取込してください。`);
      drinkAllocationBySource.set(drink.sourceKey!, {
        salesAmount: drink.salesAmount,
        backAmount: drink.backAmount!,
      });
    });
    require(Math.abs(row.drinkSales - row.drinkAllocations!.reduce((sum, drink) => sum + drink.salesAmount, 0)) < 0.001, `${row.name}のドリンク売上合計が明細と一致しません。JSONを再取込してください。`);
    const bottleCost = row.bottles.reduce((sum, bottle) => sum + bottle.costAmount, 0);
    require(Math.abs(bottleCost - row.liquorCost) < 0.001, `${row.name}の酒代原価合計が明細と一致しません。`);
  });
  require(actualBottlePairs.size === expectedBottlePairs.size
    && [...expectedBottlePairs].every((key) => actualBottlePairs.has(key)), "POS原本のボトル対象明細が不足または重複しています。JSONを再取込してください。");
  require(actualDrinkPairs.size === expectedDrinkPairs.size
    && [...expectedDrinkPairs].every((key) => actualDrinkPairs.has(key)), "POS原本のドリンク対象明細が不足または重複しています。JSONを再取込してください。");
  value.staffWork.forEach((row) => {
    require((row.kind === "regular" || row.kind === "trial") && Boolean(row.staffId) && Boolean(row.name) && money(row.hours) && row.hours > 0 && Number.isInteger(row.hours * 4), `${row.name}のスタッフ勤務が正しくありません。`);
    require(money(row.hourlyRate) && money(row.dailyPayment), `${row.name}のスタッフ給与金額が正しくありません。`);
    require(row.hourlyRate > 0, `${row.name}のスタッフ時給を1円以上に設定してください。`);
    require(/^([01]\d|2[0-3]):[0-5]\d$/.test(row.startTime)
      && /^([01]\d|2[0-3]):[0-5]\d$/.test(row.endTime)
      && hoursBetweenQuarter(row.startTime, row.endTime) === row.hours,
    `${row.name}のスタッフ勤務時間が出退勤時刻と一致しません。勤務を登録し直してください。`);
    if (row.kind === "trial") {
      // 時給による給与と実際に渡した日払いは別々に記録し、現金照合には後者を使う。
      require(Number.isSafeInteger(row.dailyPayment), `${row.name}の体入日払いは1円単位で入力してください。`);
    }
  });
  value.drivers.forEach((row) => {
    require(Boolean(row.driverId) && Boolean(row.name) && money(row.dailyRate) && money(row.dailyPayment), `${row.name}のドライバー給与金額が正しくありません。`);
  });
  require(invalidTrialBeautyExpensesForRows(value.expenses, value.casts).length === 0,
    "体入キャスト美容室手当の対象が日次キャストデータと一致しません。対象を選び直してください。");
  value.expenses.forEach((row) => require(Boolean(row.id) && Boolean(row.payee?.trim()) && money(row.amount) && row.amount > 0, "経費の支払先または金額が正しくありません。"));
  [value.dispatchStaffPayment, value.dispatchCastPayment, value.dispatchFee, value.liquorDeliveryAmount,
    value.cash.cashSales, value.cash.cardSales, value.cash.totalSales, value.cash.cashFloat,
    value.cash.expenseAndPaymentTotal, value.cash.actualClosingCash].forEach((amount) => require(money(amount), "現金照合に不正な金額があります。"));
  const staffDaily = value.staffWork.reduce((sum, row) => sum + row.dailyPayment, 0);
  require(value.staffDailyPaymentTotal === staffDaily, "スタッフ日払い合計が勤務明細と一致しません。");
  const employeePayments = normalizeDailyEmployeePayments(value.employeePayments ?? value.employeePaymentsJson);
  require(employeePayments.every((employee) => !value.staffWork.some((work) => work.staffId === employee.staffId)),
    "同じスタッフがアルバイト勤務と社員日払いに重複しています。");
  const employeeDaily = employeePayments.reduce((sum, row) => sum + row.dailyPayment, 0);
  const expenseTotal = value.expenses.reduce((sum, row) => sum + row.amount, 0);
  const castDaily = value.casts.reduce((sum, row) => sum + row.dailyPayment, 0);
  const driverDaily = value.drivers.reduce((sum, row) => sum + row.dailyPayment, 0);
  const paymentTotal = expenseTotal + castDaily + staffDaily + employeeDaily + driverDaily
    + value.dispatchStaffPayment + value.dispatchCastPayment + value.dispatchFee;
  const cashProfit = value.sales.cashSales - paymentTotal;
  const funding = value.cash.funding;
  require(Boolean(funding), "現金補充・返済を確認してから送信してください。");
  require(funding?.schema === 2 || (funding?.schema === 1 && before !== null && sameCashReconciliation(before.cash, value.cash)),
    "新規送信・保存済み現金の変更は、新しい補充・返済フォームで実際の金額を確認してください。");
  const fundingErrors = cashFundingIssues(value.cash);
  require(fundingErrors.length === 0, fundingErrors.join("\n"));
  require(funding?.confirmed === true, "営業終了時の現金を確認してから送信してください。");
  const expectedClosingCash = value.cash.cashFloat + cashProfit
    + (funding?.companyTransfer || 0) - (funding?.personalRepayment || 0);
  require(value.cash.cashSales === value.sales.cashSales && value.cash.cardSales === value.sales.cardSales && value.cash.totalSales === value.sales.totalSales, "現金照合の売上がPOS売上と一致しません。");
  require(value.cash.expenseAndPaymentTotal === paymentTotal, "経費・日払い・派遣支払の合計が現金照合と一致しません。");
  require(value.cash.expectedClosingCash === expectedClosingCash && value.cash.cashProfit === cashProfit, "計算上の現金残額が一致しません。");
  require(value.cash.difference === value.cash.actualClosingCash - expectedClosingCash, "現金照合差額が一致しません。");
  require(expectedClosingCash >= 0 && value.cash.actualClosingCash === expectedClosingCash && value.cash.difference === 0,
    "現金差額が0円になるように営業終了時の現金残額を確認してください。");
  require((value.integrityIssues?.length || 0) === 0, "不完全な店舗データは送信できません。");
}

type EntryEventPlan = Record<string, IntroducerEntryEvent | null>;
type IntroducerMonthEventPlan = Record<string, IntroducerMonthEvent>;

function serverTimestampAwareEqual(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === "object" && !Array.isArray(expected)
    && (expected as Record<string, unknown>)[".sv"] === "timestamp") {
    return Number.isSafeInteger(actual) && Number(actual) >= 0;
  }
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length
      && expected.every((child, index) => serverTimestampAwareEqual(actual[index], child));
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
    const expectedEntries = Object.entries(expected as Record<string, unknown>)
      .filter(([, child]) => child !== undefined);
    const actualEntries = Object.entries(actual as Record<string, unknown>)
      .filter(([, child]) => child !== undefined);
    if (actualEntries.length !== expectedEntries.length) return false;
    return expectedEntries.every(([key, child]) => serverTimestampAwareEqual(
      (actual as Record<string, unknown>)[key],
      child,
    ));
  }
  return Object.is(actual, expected);
}

async function entryEventPlanApplied(plan: EntryEventPlan) {
  const checks = await Promise.all(Object.entries(plan).map(async ([path, expected]) => {
    const actual = (await get(rootRef(path))).val();
    if (expected === null) return actual === null;
    return JSON.stringify(canonicalComparisonValue(actual)) === JSON.stringify(canonicalComparisonValue(expected));
  }));
  return checks.every(Boolean);
}

async function applyEntryEventPlanAfterCastSaved(plan: EntryEventPlan) {
  if (!Object.keys(plan).length) return;
  try {
    await update(rootRef(), clean(plan));
    return;
  } catch {
    // 応答だけ失われた場合は、同じupdatedAtで再更新してrulesに拒否される前に保存結果を確認する。
    if (await entryEventPlanApplied(plan).catch(() => false)) return;
  }
  try {
    await update(rootRef(), clean(plan));
    return;
  } catch {
    if (await entryEventPlanApplied(plan).catch(() => false)) return;
  }
  throw new Error("キャスト本体は保存されましたが、入店顧問料履歴を同期できませんでした。最新データを読み込み、同じキャストをもう一度保存してください。");
}

async function introducerMonthEventPlanApplied(plan: IntroducerMonthEventPlan) {
  const checks = await Promise.all(Object.entries(plan).map(async ([path, expected]) => {
    const actual = (await get(rootRef(path))).val();
    return serverTimestampAwareEqual(actual, expected);
  }));
  return checks.every(Boolean);
}

class AmbiguousConversionWriteError extends Error {}
class AmbiguousCastAndIntroducerWriteError extends Error {}

async function castAndIntroducerPlansApplied(
  castId: string,
  expectedCast: Record<string, unknown>,
  entryEventPlan: EntryEventPlan,
  introducerMonthEventPlan: IntroducerMonthEventPlan,
) {
  const [castSnapshot, entriesApplied, monthEventsApplied] = await Promise.all([
    get(rootRef(`casts/${castId}`)),
    entryEventPlanApplied(entryEventPlan),
    introducerMonthEventPlanApplied(introducerMonthEventPlan),
  ]);
  return Boolean(castSnapshot.exists()
    && JSON.stringify(canonicalComparisonValue(castSnapshot.val())) === JSON.stringify(canonicalComparisonValue(expectedCast))
    && entriesApplied
    && monthEventsApplied);
}

async function applyCastAndIntroducerPlansAtomically(
  castId: string,
  expectedCast: Record<string, unknown>,
  entryEventPlan: EntryEventPlan,
  introducerMonthEventPlan: IntroducerMonthEventPlan,
) {
  const plan = clean({
    [`casts/${castId}`]: expectedCast,
    ...entryEventPlan,
    ...introducerMonthEventPlan,
  });
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await update(rootRef(), plan);
      return;
    } catch (error) {
      lastError = error;
      try {
        if (await castAndIntroducerPlansApplied(castId, expectedCast, entryEventPlan, introducerMonthEventPlan)) return;
      } catch {
        if (attempt === 1) {
          throw new AmbiguousCastAndIntroducerWriteError(
            "キャストと紹介者履歴の保存結果を確認できませんでした。通信状態を確認し、最新データを読み込んでください。",
          );
        }
      }
    }
  }
  throw lastError;
}

async function applyConversionPlanWithVerification(
  plan: Record<string, unknown>,
  isApplied: () => Promise<boolean>,
  operation = "在籍化",
) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await update(rootRef(), clean(plan));
      return;
    } catch (error) {
      lastError = error;
      try {
        if (await isApplied()) return;
      } catch {
        if (attempt === 1) {
          throw new AmbiguousConversionWriteError(
            `${operation}の保存結果を確認できませんでした。通信状態を確認し、最新データを読み込んでから在籍・体入データの状態を確認してください。`,
          );
        }
      }
    }
  }
  throw lastError;
}

async function conversionPlanApplied(
  activePath: string,
  expectedActive: Record<string, unknown>,
  trialPath: string,
  convertedField: "convertedToCastId" | "convertedToStaffId",
  activeId: string,
  entryEventPlan: EntryEventPlan = {},
  introducerMonthEventPlan: IntroducerMonthEventPlan = {},
) {
  const [activeSnapshot, trialSnapshot, eventsApplied, monthEventsApplied] = await Promise.all([
    get(rootRef(activePath)),
    get(rootRef(trialPath)),
    entryEventPlanApplied(entryEventPlan),
    introducerMonthEventPlanApplied(introducerMonthEventPlan),
  ]);
  const active = activeSnapshot.val();
  const trial = trialSnapshot.val() as (Record<string, unknown> & ConversionLockCarrier) | null;
  return Boolean(
    active
      && JSON.stringify(canonicalComparisonValue(active)) === JSON.stringify(canonicalComparisonValue(expectedActive))
      && trial?.[convertedField] === activeId
      && !trial.conversionLock
      && eventsApplied
      && monthEventsApplied,
  );
}

function entryEventFinancialFields(value: Partial<CastRecord> | null) {
  return [value?.hiredAt || "", value?.introducerId || "", Number(value?.entryAdvisoryFee || 0)].join("\u0000");
}

async function prepareEntryEventPlan(
  before: CastRecord | null,
  next: CastRecord,
  introducer: IntroducerRecord | null,
  user: User,
  selectedMonth?: string,
): Promise<EntryEventPlan> {
  if (next.entryInstallments && (!before || before.entryInstallments)) return {};
  const financialFieldsUnchanged = Boolean(before
    && entryEventFinancialFields(before) === entryEventFinancialFields(next));
  const [eventsSnapshot, statesSnapshot] = await Promise.all([
    get(rootRef("introducerEntryEvents")),
    get(rootRef("accountingMonthStates")),
  ]);
  const allEvents = (eventsSnapshot.val() || {}) as Record<string, Record<string, IntroducerEntryEvent>>;
  const states = (statesSnapshot.val() || {}) as Record<string, AccountingMonthState>;
  const existing = Object.entries(allEvents).flatMap(([month, rows]) => {
    const event = rows?.[next.id];
    return event ? [{ month, event }] : [];
  });
  if (next.entryInstallments) {
    // 一括から分割へ変更する場合だけ、旧イベントもキャストと同じ更新で取り消す。
    const plan: EntryEventPlan = {};
    for (const { month } of existing) {
      if (states[month] && states[month].status !== "open") throw new Error(`${month}月度の入店顧問料は確定済みまたは確定処理中です。`);
      plan[`introducerEntryEvents/${month}/${next.id}`] = null;
    }
    return plan;
  }
  const desiredMonth = validDate(next.hiredAt) ? next.hiredAt!.slice(0, 7) : "";
  const operationMonth = Number.isFinite(Date.parse(next.updatedAt || ""))
    ? japanMonthFromTimestamp(next.updatedAt)
    : "";
  const currentEntry = existing.find((row) => row.month === desiredMonth)?.event;
  // 同じ採用日・紹介者の0円は、一回限りの入店顧問料の明示的な取消し。
  // 履歴を消すだけでは、日次に保存済みの旧金額が再び採用されるため0円を残す。
  const cancelsEntryFee = Boolean(before && desiredMonth && introducer && next.introducerId
    && next.entryAdvisoryFee === 0
    && before.hiredAt === next.hiredAt && before.introducerId === next.introducerId
    && (!currentEntry || (currentEntry.hiredAt === next.hiredAt && currentEntry.introducerId === next.introducerId)));
  if (cancelsEntryFee && introducer) {
    if (currentEntry?.amount === 0) return {};
    if (states[desiredMonth] && states[desiredMonth].status !== "open") {
      // 元々0円で履歴もないキャストの名称・備考編集だけは妨げない。
      if (financialFieldsUnchanged && !currentEntry) return {};
      throw new Error(desiredMonth + "は月次確定処理中または確定済みのため、入店顧問料を変更できません。先に月次確定を解除してください。");
    }
    const eventTimestamp = nextEventTimestamp(next.updatedAt, currentEntry?.updatedAt);
    const cancelled: IntroducerEntryEvent = {
      ...(currentEntry || {
        id: next.id, month: desiredMonth, hiredAt: next.hiredAt!, castId: next.id, castName: next.name,
        introducerId: introducer.id, introducerName: introducer.name, feeType: introducer.feeType,
        createdAt: eventTimestamp, createdBy: user.uid,
      }),
      amount: 0, updatedAt: eventTimestamp, updatedBy: user.uid,
    };
    return { ["introducerEntryEvents/" + desiredMonth + "/" + next.id]: cancelled };
  }
  const unchangedHistoricalFee = Boolean(before
    && before.hiredAt === next.hiredAt
    && before.introducerId === next.introducerId
    && Number(before.entryAdvisoryFee || 0) === Number(next.entryAdvisoryFee || 0)
    && Number(next.entryAdvisoryFee || 0) > 0);
  const shouldStore = Boolean(
    desiredMonth && next.introducerId && introducer && (introducer.entryAdvisoryEnabled || unchangedHistoricalFee)
      && nonNegative(next.entryAdvisoryFee) && Number(next.entryAdvisoryFee) > 0,
  );
  // 入店顧問料は採用月に一度だけ発生する履歴。後月の紹介者・顧問料変更で
  // 採用月の保存済みスナップショットを遡って置換しない。
  if (existing.length > 0
    && desiredMonth
    && operationMonth !== desiredMonth
    && selectedMonth !== desiredMonth
    && before?.hiredAt === next.hiredAt) return {};
  if (financialFieldsUnchanged) {
    const current = existing.find((row) => row.month === desiredMonth)?.event;
    const currentMatches = Boolean(current
      && current.castId === next.id
      && current.hiredAt === next.hiredAt
      && current.introducerId === next.introducerId
      && current.amount === Number(next.entryAdvisoryFee));
    // 作成済みイベントは当時の紹介者名・報酬形態・キャスト名を保持する。
    // マスタの名称変更・無効化・物理削除やキャスト名だけの変更では過去イベントを書き換えない。
    if ((currentMatches && existing.length === 1) || (!shouldStore && existing.length === 0)) return {};
  }
  const affectedMonths = new Set(existing.map((row) => row.month));
  if (shouldStore) affectedMonths.add(desiredMonth);
  for (const month of affectedMonths) {
    if (states[month] && states[month].status !== "open") {
      // 財務条件が変わらない編集では、確定月の履歴を補正・削除せずそのまま保持する。
      // 不足・旧形式イベントは計算側で現マスタとの一致を検証し、名称や備考の編集だけを妨げない。
      if (financialFieldsUnchanged) return {};
      throw new Error(`${month}は月次確定処理中または確定済みのため、入店顧問料に関わる採用日・紹介者・金額を変更できません。`);
    }
  }
  const plan: EntryEventPlan = {};
  existing.forEach(({ month }) => { plan[`introducerEntryEvents/${month}/${next.id}`] = null; });
  if (shouldStore && introducer) {
    const previous = existing.find((row) => row.month === desiredMonth)?.event;
    const timestamp = now();
    plan[`introducerEntryEvents/${desiredMonth}/${next.id}`] = {
      id: next.id,
      month: desiredMonth,
      hiredAt: next.hiredAt!,
      castId: next.id,
      castName: next.name,
      introducerId: introducer.id,
      introducerName: introducer.name,
      feeType: introducer.feeType,
      amount: Number(next.entryAdvisoryFee),
      createdAt: previous?.createdAt || timestamp,
      createdBy: previous?.createdBy || user.uid,
      updatedAt: timestamp,
      updatedBy: user.uid,
    };
  }
  return plan;
}

async function requireUser(user: User, roles?: Role[]) {
  // 新規操作の入口だけで検証する。開始済みの多段更新やロック解放を途中で止めない。
  await assertCurrentClientRelease();
  const role = await userRole(user);
  if (roles && !roles.includes(role)) throw new Error("この操作を実行する権限がありません。");
  return role;
}

export async function userRole(user: User): Promise<Role> {
  const snapshot = await get(ref(database, `users/${user.uid}/role`));
  const role = String(snapshot.val() || "");
  if (typeof window === "undefined" && role === (process.env.VERCEL_ENV === "production" ? "shopServerMain" : "shopServerDev")) return "shop";
  if (role === "shop" || role === "accounting" || role === "op") return role;
  throw new Error("Firebaseのusers/{uid}/roleにshop、accounting、opのいずれかを設定してください。");
}

export async function loadWorkspaceData(role?: Role, workMonth?: string): Promise<AccountingWorkspaceData> {
  const accountingAccess = role === "accounting" || role === "op";
  const [casts, staff, drivers, introducers, liquor, closings, cashFloat, adjustments, entryEvents, introducerDeletionCommits, introducerMonthEvents, monthStates, monthSnapshots, transportSettings, transportMonths, beautyMonths] = await Promise.all([
    get(rootRef("casts")), get(rootRef("staff")), get(rootRef("drivers")), get(rootRef("introducers")),
    get(rootRef("liquorCosts")), get(rootRef("history")), get(rootRef("config/cashFloat")),
    accountingAccess ? get(rootRef("accountingAdjustments")) : Promise.resolve(null),
    accountingAccess ? get(rootRef("introducerEntryEvents")) : Promise.resolve(null),
    get(rootRef("introducerDeletionCommits")), get(rootRef("introducerMonthEvents")),
    get(rootRef("accountingMonthStates")),
    accountingAccess ? get(rootRef("accountingMonthSnapshots")) : Promise.resolve(null),
    get(rootRef("config/transportSettings")), get(rootRef("transportMonths")),
    get(rootRef("beautyMonths")),
  ]);
  const allCastRows = asArray<CastRecord & { deletedAt?: string }>(casts.val());
  const allStaffRows = asArray<StaffRecord & { deletedAt?: string }>(staff.val());
  const entryEventRows = Object.entries((entryEvents?.val() || {}) as Record<string, Record<string, IntroducerEntryEvent>>)
    .flatMap(([month, rows]) => Object.entries(rows || {}).map(([id, row]) => ({ ...row, id, month })));
  const introducerDeletionCommitRows = Object.entries((introducerDeletionCommits.val() || {}) as Record<string, IntroducerDeletionCommit>)
    .flatMap(([id, row]) => {
      const normalized = normalizeIntroducerDeletionCommit(row, id);
      return normalized ? [normalized] : [];
    });
  const introducerMonthEventRows = Object.entries((introducerMonthEvents.val() || {}) as Record<string, Record<string, IntroducerMonthEvent>>)
    .flatMap(([month, rows]) => Object.entries(rows || {}).flatMap(([id, row]) => {
      const normalized = normalizeIntroducerMonthEvent(row, month, id);
      return normalized ? [normalized] : [];
    }));
  const monthStateRows = Object.entries((monthStates?.val() || {}) as Record<string, Omit<AccountingMonthState, "month">>)
    .map(([month, row]) => ({ ...row, month }));
  const monthSnapshotRows = Object.entries((monthSnapshots?.val() || {}) as Record<string, Record<string, MonthlyAccountingSnapshot>>)
    .flatMap(([month, rows]) => Object.entries(rows || {}).flatMap(([revision, row]) => {
      const normalized = normalizeMonthlyAccountingSnapshot(row, month, Number(revision));
      return normalized ? [normalized] : [];
    }));
  const closingRows = asArray<DailyClosing>(closings.val()).map(normalizeDailyClosing).sort((a, b) => b.businessDate.localeCompare(a.businessDate));
  const transportMonthRows = Object.fromEntries(Object.entries((transportMonths.val() || {}) as Record<string, unknown>)
    .map(([month, value]) => [month, normalizeTransportMonth(value)]));
  const beautyMonthRows = Object.fromEntries(Object.entries((beautyMonths.val() || {}) as Record<string, unknown>)
    .map(([month, value]) => [month, normalizeBeautyMonth(value)]));
  const transportLegacyInputs: Record<string, CastAccountingInput[]> = {};
  const transportLegacyRemote: Record<string, Record<string, number>> = {};
  // 店舗には旧送迎のみ読み取りを許可し、源泉や経費などの経理入力を取得しない。
  if (!accountingAccess) {
    const months = workMonth ? [workMonth] : [...new Set([...closingRows.map((row) => row.businessDate.slice(0, 7)), ...Object.keys(transportMonthRows), ...monthStateRows.map((row) => row.month)])];
    await Promise.all(months.map(async (month) => {
      const [inputs, remote] = await Promise.all([
        get(query(rootRef(`accountingAdjustments/${month}/castInputs`), orderByChild("kind"), equalTo("transport"))),
        get(rootRef(`accountingAdjustments/${month}/driverRemoteAllowance`)),
      ]);
      transportLegacyInputs[month] = normalizeCastAccountingInputs(inputs.val());
      transportLegacyRemote[month] = remote.val() || {};
    }));
  }
  return {
    transportSettings: normalizeTransportSettings(transportSettings.val()), transportMonths: transportMonthRows,
    beautyMonths: beautyMonthRows,
    transportLegacyInputs, transportLegacyRemote,
    casts: allCastRows.filter((row) => !row.deletedAt).sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "ja")),
    staff: allStaffRows.filter((row) => !row.deletedAt).sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "ja")),
    drivers: asArray<DriverRecord>(drivers.val()).sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "ja")),
    introducers: asArray<IntroducerRecord>(introducers.val()).sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "ja")),
    liquor: asArray<LiquorRecord>(liquor.val()).sort((a, b) => String(a.kind || "").localeCompare(String(b.kind || "")) || String(a.name || "").localeCompare(String(b.name || ""), "ja")),
    closings: closingRows,
    adjustments: Object.entries((adjustments?.val() || {}) as Record<string, Omit<MonthlyAdjustments, "month">>)
      .map(([month, row]) => normalizeMonthlyAdjustments({ month, ...row } as MonthlyAdjustments)),
    cashFloat: Number(cashFloat.val() ?? 200000),
    // 店舗でも、取消前のIDを参照する送迎登録の確認・訂正に使う。
    archivedCasts: allCastRows.filter((row) => row.deletedAt && (accountingAccess || row.entryCancelledAt)),
    archivedStaff: accountingAccess ? allStaffRows.filter((row) => Boolean(row.deletedAt)) : [],
    introducerEntryEvents: entryEventRows,
    introducerDeletionCommits: introducerDeletionCommitRows,
    introducerMonthEvents: introducerMonthEventRows,
    monthStates: monthStateRows,
    monthSnapshots: monthSnapshotRows,
  };
}

async function loadIntroducer(introducerId: string | undefined) {
  if (!introducerId) return null;
  const row = (await get(rootRef(`introducers/${introducerId}`))).val() as Omit<IntroducerRecord, "id"> | null;
  // Firebase内のマスタはパスをIDとして保存するため、参照時に必ず復元する。
  return row ? { ...row, id: introducerId } as IntroducerRecord : null;
}

function normalizeCastAdvisoryFees(
  value: Partial<CastRecord>,
  before: CastRecord | null,
  introducerId: string | undefined,
  introducer: IntroducerRecord | null,
) {
  if (value.attendanceAdvisoryFee !== undefined && !nonNegative(value.attendanceAdvisoryFee)) {
    throw new Error("出勤顧問料が正しくありません。");
  }
  if (value.entryAdvisoryFee !== undefined && !nonNegative(value.entryAdvisoryFee)) {
    throw new Error("入店顧問料が正しくありません。");
  }
  if (!introducerId || value.status === "trial") {
    return { attendanceAdvisoryFee: undefined, entryAdvisoryFee: undefined };
  }
  if (!introducer) {
    // 紹介者が旧版で物理削除済みでも、既存キャストの非財務編集は許可して当時条件を保持する。
    if (!before || before.introducerId !== introducerId) {
      throw new Error("選択された紹介者データが見つかりません。紹介者を選び直してください。");
    }
    if ((Object.hasOwn(value, "attendanceAdvisoryFee") && value.attendanceAdvisoryFee !== before.attendanceAdvisoryFee)
      || (Object.hasOwn(value, "entryAdvisoryFee") && value.entryAdvisoryFee !== before.entryAdvisoryFee)) {
      throw new Error("削除済みの紹介者に紐づく顧問料は変更できません。紹介者を選び直してください。");
    }
    return {
      attendanceAdvisoryFee: before.attendanceAdvisoryFee,
      entryAdvisoryFee: before.entryAdvisoryFee,
    };
  }
  return {
    attendanceAdvisoryFee: introducer.attendanceAdvisoryEnabled
      ? value.attendanceAdvisoryFee ?? before?.attendanceAdvisoryFee
      : undefined,
    // 既に発生済みの一回限りの入店顧問料は、紹介者マスタを後日無効化しても消さない。
    entryAdvisoryFee: introducer.entryAdvisoryEnabled
      || (before?.introducerId === introducerId && Number(before.entryAdvisoryFee || 0) > 0)
      ? value.entryAdvisoryFee ?? before?.entryAdvisoryFee
      : undefined,
  };
}

function introducerTermsSnapshot(
  next: Pick<CastRecord, "attendanceAdvisoryFee" | "entryAdvisoryFee">,
  introducer: IntroducerRecord,
): NonNullable<IntroducerMonthEvent["introducer"]> {
  return {
    id: introducer.id,
    name: introducer.name,
    feeType: introducer.feeType,
    attendanceAdvisoryEnabled: Boolean(introducer.attendanceAdvisoryEnabled),
    entryAdvisoryEnabled: Boolean(introducer.entryAdvisoryEnabled),
    attendanceAdvisoryFee: introducer.attendanceAdvisoryEnabled ? Number(next.attendanceAdvisoryFee || 0) : 0,
    entryAdvisoryFee: introducer.entryAdvisoryEnabled ? Number(next.entryAdvisoryFee || 0) : 0,
  };
}

async function requireOpenIntroducerMonthEventPlan(month: string, plan: IntroducerMonthEventPlan) {
  if (Object.keys(plan).length) await assertMonthOpen(month);
  return plan;
}

async function prepareIntroducerReassignmentPlan(
  before: CastRecord | null,
  next: CastRecord,
  introducer: IntroducerRecord | null,
  timestamp: string,
  user: User,
): Promise<IntroducerMonthEventPlan> {
  const month = japanMonthFromTimestamp(timestamp);
  const path = `introducerMonthEvents/${month}/${next.id}`;
  const sourcePath = next.convertedFromTrialId
    ? `introducerMonthEvents/${month}/${next.convertedFromTrialId}`
    : undefined;
  const [directSnapshot, sourceSnapshot] = await Promise.all([
    get(rootRef(path)),
    sourcePath ? get(rootRef(sourcePath)) : Promise.resolve(null),
  ]);
  const existingCandidates = [
    ...(directSnapshot.exists() ? [{
      event: normalizeIntroducerMonthEvent(directSnapshot.val(), month, next.id),
      castId: next.id,
      direct: true,
    }] : []),
    ...(sourceSnapshot?.exists() ? [{
      event: normalizeIntroducerMonthEvent(sourceSnapshot.val(), month, next.convertedFromTrialId!),
      castId: next.convertedFromTrialId!,
      direct: false,
    }] : []),
  ];
  if (!existingCandidates.length) return {};
  if (existingCandidates.some((candidate) => !candidate.event)) {
    throw new Error("紹介者の削除・再設定履歴が不正です。Firebaseデータを確認してください。");
  }
  // direct pathを固定優先すると、在籍化後に体入側へ保存された新しい履歴を
  // 在籍レコードの再保存だけでは上書きできない。人物alias全体の実効順で選ぶ。
  const rawExisting = existingCandidates
    .map((candidate) => ({ ...candidate, event: candidate.event! }))
    .sort((left, right) => compareIntroducerMonthEventEffectiveOrder(left.event, right.event))
    .at(-1)!;
  const existing = rawExisting.event;
  // 条件の比較元はalias全体の最新イベントだが、書込先のrevision/created metadataは
  // direct pathに既存行があれば必ずその行を引き継ぐ（Firebase rulesのCAS条件）。
  const directExisting = existingCandidates.find((candidate) => candidate.direct)?.event;
  const eventTimestamp = nextEventTimestamp(timestamp, directExisting?.updatedAt || existing.updatedAt);
  if (!introducer || !next.introducerId) {
    if (existing.state === "deleted") return {};
    // 削除するのは書込先directの古い状態ではなく、人物alias全体で最後に
    // 有効だった紹介者。revision/created metadataだけをdirectから引き継ぐ。
    const deletedSource = { id: existing.introducer!.id, name: existing.introducer!.name };
    return requireOpenIntroducerMonthEventPlan(month, {
      [path]: {
        id: next.id,
        month,
        castId: next.id,
        castName: next.name,
        state: "deleted",
        deletedIntroducerId: deletedSource.id,
        deletedIntroducerName: deletedSource.name,
        deletedAt: eventTimestamp,
        deletedBy: user.uid,
        ...(!rawExisting.direct
          ? { sourceCastId: existing.castId }
          : directExisting?.sourceCastId ? { sourceCastId: directExisting.sourceCastId } : {}),
        revision: directExisting ? directExisting.revision + 1 : 1,
        createdAt: directExisting?.createdAt || timestamp,
        createdBy: directExisting?.createdBy || user.uid,
        updatedAt: eventTimestamp,
        updatedAtMs: serverOrderTimestamp(),
        updatedBy: user.uid,
      },
    });
  }
  const nextTerms = introducerTermsSnapshot(next, introducer);
  const settingChanged = before?.introducerId !== next.introducerId;
  const sameTerms = existing.state === "reassigned"
    && JSON.stringify(canonicalComparisonValue(existing.introducer)) === JSON.stringify(canonicalComparisonValue(nextTerms));
  if (rawExisting.direct && sameTerms && !settingChanged && existing.castName === next.name) return {};
  const changesIntroducer = existing.state !== "reassigned"
    || existing.introducer?.id !== next.introducerId
    || settingChanged
    || !rawExisting.direct;
  return requireOpenIntroducerMonthEventPlan(month, {
    [path]: {
      ...(directExisting || {
        id: next.id,
        month,
        castId: next.id,
        deletedIntroducerId: existing.deletedIntroducerId,
        deletedIntroducerName: existing.deletedIntroducerName,
        deletedAt: existing.deletedAt,
        deletedBy: existing.deletedBy,
        sourceCastId: existing.castId,
        createdAt: timestamp,
        createdBy: user.uid,
      }),
      castName: next.name,
      state: "reassigned",
      introducer: nextTerms,
      // 同一紹介者の顧問料だけを変更した場合、再設定日時は動かさない。
      // これにより再設定後に保存された日次が引き続き優先される。
      reassignedAt: changesIntroducer ? eventTimestamp : existing.reassignedAt,
      reassignedAtMs: changesIntroducer ? serverOrderTimestamp() : existing.reassignedAtMs,
      reassignedBy: changesIntroducer ? user.uid : existing.reassignedBy,
      revision: directExisting ? directExisting.revision + 1 : 1,
      updatedAt: eventTimestamp,
      updatedAtMs: serverOrderTimestamp(),
      updatedBy: user.uid,
    },
  });
}

async function prepareConvertedCastIntroducerMonthPlan(
  trialId: string,
  active: CastRecord,
  introducer: IntroducerRecord | null,
  timestamp: string,
  user: User,
): Promise<IntroducerMonthEventPlan> {
  const month = japanMonthFromTimestamp(timestamp);
  const sourceSnapshot = await get(rootRef(`introducerMonthEvents/${month}/${trialId}`));
  if (!sourceSnapshot.exists()) return {};
  const source = normalizeIntroducerMonthEvent(sourceSnapshot.val(), month, trialId);
  if (!source) throw new Error("体入キャストの紹介者削除履歴が不正です。Firebaseデータを確認してください。");
  // 紹介者なしで在籍化し、変換元が既にdeletedなら計算側がその履歴を辿れる。
  // 変換元がreassignedの場合は、紹介者なしへの変更をactive側のdeleted履歴として残す。
  if ((!introducer || !active.introducerId) && source.state === "deleted") return {};
  if (!introducer || !active.introducerId) {
    const deleted: IntroducerMonthEvent = {
      id: active.id,
      month,
      castId: active.id,
      castName: active.name,
      state: "deleted",
      deletedIntroducerId: source.introducer!.id,
      deletedIntroducerName: source.introducer!.name,
      deletedAt: timestamp,
      deletedBy: user.uid,
      sourceCastId: trialId,
      revision: 1,
      createdAt: timestamp,
      createdBy: user.uid,
      updatedAt: timestamp,
      updatedAtMs: serverOrderTimestamp(),
      updatedBy: user.uid,
    };
    return { [`introducerMonthEvents/${month}/${active.id}`]: deleted };
  }
  const base: IntroducerMonthEvent = {
    id: active.id,
    month,
    castId: active.id,
    castName: active.name,
    state: "reassigned",
    deletedIntroducerId: source.deletedIntroducerId,
    deletedIntroducerName: source.deletedIntroducerName,
    deletedAt: source.deletedAt,
    deletedBy: source.deletedBy,
    sourceCastId: trialId,
    revision: 1,
    createdAt: timestamp,
    createdBy: user.uid,
    updatedAt: timestamp,
    updatedAtMs: serverOrderTimestamp(),
    updatedBy: user.uid,
  };
  base.introducer = introducerTermsSnapshot(active, introducer);
  base.reassignedAt = timestamp;
  base.reassignedAtMs = serverOrderTimestamp();
  base.reassignedBy = user.uid;
  return { [`introducerMonthEvents/${month}/${active.id}`]: base };
}

type TrialPerson = CastRecord | StaffRecord;

// RTDBの保護ルールが日付と確定月を照合するための内部キー。フォームの値は採用しない。
function trialMonthKey(existing: TrialPerson | null, incoming: Partial<TrialPerson>) {
  return incoming.status === "trial" && (!existing || (existing as { trialMonthKey?: string }).trialMonthKey)
    ? (incoming.trialDate ?? existing?.trialDate)?.slice(0, 7) : undefined;
}

function trialConverted(person: TrialPerson) {
  return ("convertedToCastId" in person && !!person.convertedToCastId)
    || ("convertedToStaffId" in person && !!person.convertedToStaffId);
}

async function assertStoreTrialRegistration(value: Partial<TrialPerson>, date: string) {
  if (!validDate(date) || value.trialDate !== date || value.status !== "trial" || value.id
    || value.deletedAt || value.convertedFromTrialId || value.hiredAt || value.departedAt
    || ("convertedToCastId" in value && value.convertedToCastId)
    || ("convertedToStaffId" in value && value.convertedToStaffId)) {
    throw new Error("営業日と同じ日付で新規の体入を登録してください。");
  }
  await assertMonthOpen(date.slice(0, 7));
}

function assertTrialMasterEdit(existing: TrialPerson | null, value: Partial<TrialPerson>) {
  if (!existing || existing.status !== "trial") return;
  if (value.trialDate !== undefined && value.trialDate !== existing.trialDate
    && (trialConverted(existing) || Object.keys(existing.trialDailyRates || {}).length > 0)) {
    throw new Error("入店済み、または再体入がある場合は初回の体入日を変更できません。");
  }
  // 旧マスタは月度設定と元の単価が異なる場合がある。どちらの表示から保存しても原額を保持する。
  if (value.trialHourlyRate !== undefined && value.trialHourlyRate !== existing.trialHourlyRate
    && value.trialHourlyRate !== trialRateOnDate(existing, existing.trialDate || "")) {
    throw new Error("登録済みの体入時給は共通フォームで変更できません。店舗作業で対象日の時給を訂正してください。");
  }
}

/** 再体入は本人のマスタに日付単位で追加。日次の送信と取消は同一ロックで直列化する。 */
export async function updateTrialDay(
  kind: "cast" | "staff", person: TrialPerson, date: string, rate: number | null,
  mode: "add" | "remove", user: User,
) {
  await requireUser(user, mode === "add" ? ["shop", "op"] : undefined);
  if (!validDate(date) || !person.id || !/^[A-Za-z0-9_-]+$/.test(person.id)
    || (kind !== "cast" && kind !== "staff") || (mode !== "add" && mode !== "remove")) {
    throw new Error("体入データまたは営業日が正しくありません。");
  }
  if (mode === "add" ? !Number.isSafeInteger(rate) || rate === null || rate < 1 : rate !== null) {
    throw new Error("体入時給は1円以上の整数で入力してください。");
  }
  const month = date.slice(0, 7);
  const path = kind === "cast" ? "casts" : "staff";
  await assertMonthOpen(month);
  const lock = mode === "remove"
    ? await acquireCashManagementLock(`${path}_${person.id}_${date}`, "removeTrialDay", user, month)
    : undefined;
  try {
    if (lock) {
      const recorded = await get(query(rootRef("history"), orderByChild("businessDate"), equalTo(date)));
      if (asArray<DailyClosing>(recorded.val()).some((day) => day.businessDate === date && (kind === "cast"
        ? Object.values(day.casts || {}).some((row) => row?.masterId === person.id)
        : Object.values(day.staffWork || {}).some((row) => row?.staffId === person.id)))) {
        throw new Error("この体入日は日次データで使用中です。差戻し・取下げ中のデータも確認してください。");
      }
      await assertCashManagementLockOwned(lock);
    }
    const timestamp = now();
    await runReadyTransaction(rootRef(`${path}/${person.id}`), (current) => {
      const existing = current as (TrialPerson & ConversionLockCarrier) | null;
      if (!existing || existing.status !== "trial" || existing.deletedAt || trialConverted(existing)
        || ("employmentType" in existing && existing.employmentType === "employee")) {
        throw new Error("入店済み・削除済み、または対象外の体入データです。最新データを読み込んでください。");
      }
      assertConversionUnlocked(existing);
      assertFresh(existing, person.updatedAt);
      if (existing.name !== person.name || !existing.trialDate || !validDate(existing.trialDate)
        || !existing.trialDate.startsWith(`${month}-`) || date <= existing.trialDate) {
        throw new Error("同じ営業月で、選択した本人の初回体入日より後の営業日を指定してください。");
      }
      const rates = { ...existing.trialDailyRates };
      if (mode === "add") {
        if (Object.hasOwn(rates, date)) throw new Error("この営業日にはすでに体入登録されています。");
        rates[date] = rate!;
      } else {
        if (!Object.hasOwn(rates, date)) throw new Error("取消対象の再体入日が見つかりません。");
        delete rates[date];
      }
      return clean({
        ...withoutInternalFields(existing),
        trialDailyRates: Object.keys(rates).length ? rates : undefined, trialMonthKey: month,
        ...(kind === "cast" ? { previousUpdatedAt: existing.updatedAt } : {}),
        updatedAt: nextEventTimestamp(timestamp, existing.updatedAt),
      });
    }, { applyLocally: false });
  } finally {
    if (lock) await releaseCashManagementLock(lock).catch(() => undefined);
  }
}

async function entryPlanStates(): Promise<PlanStates> {
  return (await get(rootRef("accountingMonthStates"))).val() ?? {};
}

async function prepareCastInstallments(
  before: CastRecord | null, edit: EntryPlanEdit | undefined, hiredMonth: string | undefined,
  month: string | undefined, introducer: IntroducerRecord | null, selectsIntroducer: boolean,
) {
  if (!before?.entryInstallments && (!edit || edit.mode === "single")) return undefined;
  if (!hiredMonth || !month || !isCastMonth(month)) throw new Error("入店顧問料の対象月を指定してください。");
  const [states, masters] = await Promise.all([
    entryPlanStates(), before?.entryInstallments ? get(rootRef("introducers")) : null,
  ]);
  const payees = masters ? new Set(Object.keys(masters.val() ?? {})) : undefined;
  const previous = castIntroducerOverrideForMonth(before ?? undefined, month);
  const priorId = previous === false ? undefined : previous?.id ?? before?.introducerId;
  const currentId = priorId && payees?.has(priorId) ? priorId : undefined;
  const changingIntroducer = Boolean(before?.entryInstallments && selectsIntroducer && currentId !== introducer?.id);
  return resolveEntryPlan({ before, edit, hiredMonth, selectedMonth: month, introducer, changingIntroducer, states, payees });
}

export async function saveCast(
  value: Partial<CastRecord> & Pick<CastRecord, "name" | "legalName" | "status"> & { entryPlanEdit?: EntryPlanEdit },
  user: User,
  month?: string,
  storeDate?: string,
  knownTrialIds: readonly string[] = [],
) {
  await requireUser(user, storeDate !== undefined ? ["shop", "op"] : undefined);
  if (storeDate !== undefined) await assertStoreTrialRegistration(value, storeDate);
  if (month !== undefined && !isCastMonth(month)) throw new Error("キャストデータの対象月が正しくありません。");
  // 紹介者の再設定月は端末時計ではなくFirebaseサーバー時計で決める。
  const serverClock = await firebaseServerNow();
  const timestamp = serverClock.timestamp;
  const [existingSnapshot, allSnapshot] = await Promise.all([value.id ? get(rootRef(`casts/${value.id}`)) : null, get(rootRef("casts"))]);
  const id = value.id || (value.status === "trial" && validDate(value.trialDate)
    ? await newTrialId("cast", value.name, value.trialDate!, asArray<CastRecord>(allSnapshot.val()), knownTrialIds)
    : entityId("cast"));
  const before = (existingSnapshot?.val() ?? null) as CastRecord | null;
  if (value.id && !before) throw new Error("対象のキャストデータが見つかりません。最新データを読み込んでください。");
  if ((before as (CastRecord & { deletedAt?: string }) | null)?.deletedAt) throw new Error("このキャストデータは削除されています。最新データを読み込んでください。");
  assertConversionUnlocked(before as (CastRecord & ConversionLockCarrier) | null);
  assertFresh(before, value.updatedAt);
  if (before && (value.status !== before.status
    || (value.departedAt !== undefined && value.departedAt !== before.departedAt))) {
    throw new Error("在籍区分・退店日の変更は退店または退店取消から行ってください。");
  }
  const name = value.name.trim();
  const legalName = value.legalName.trim();
  if (!name || !legalName) throw new Error("キャスト名と本名を入力してください。");
  if (value.status === "active" && !validDate(value.hiredAt || before?.hiredAt)) throw new Error("採用日が正しくありません。");
  if (value.status === "trial" && !validDate(value.trialDate || before?.trialDate)) throw new Error("体入日が正しくありません。");
  if (value.status === "departed" && (!validDate(value.hiredAt || before?.hiredAt) || !validDate(value.departedAt || before?.departedAt))) throw new Error("採用日または退店日が正しくありません。");
  if (value.status === "departed" && String(value.departedAt || before?.departedAt) < String(value.hiredAt || before?.hiredAt)) throw new Error("退店日は採用日以降にしてください。");
  const hiredMonth = (value.hiredAt || before?.hiredAt)?.slice(0, 7);
  const trialMonth = (value.trialDate || before?.trialDate)?.slice(0, 7);
  const departureMonth = before?.departedAt?.slice(0, 7);
  if (month && (value.status === "trial" ? trialMonth !== month
    : !hiredMonth || month < hiredMonth || (departureMonth && month > departureMonth))) {
    throw new Error("対象月のキャストデータを選び直してください。");
  }
  let hourlyRates = value.hourlyRates || before?.hourlyRates || {};
  if (month && before && value.status !== "trial") {
    hourlyRates = { ...before.hourlyRates };
    if (value.hourlyRates && Object.hasOwn(value.hourlyRates, month)) hourlyRates[month] = value.hourlyRates[month];
  }
  const requestedTrialRate = value.trialHourlyRate ?? before?.trialHourlyRate;
  validateCastPaySetting(value.status, hourlyRates, requestedTrialRate, before);
  assertTrialMasterEdit(before, value);
  const trialHourlyRates = !before && month && value.status === "trial" && requestedTrialRate && requestedTrialRate > 0
    ? { [month]: requestedTrialRate }
    : before?.trialHourlyRates;
  if (value.status !== "trial" && Object.keys(hourlyRates).some((month) => month < String(value.hiredAt || before?.hiredAt).slice(0, 7))) throw new Error("採用月より前の月度時給は登録できません。");
  const selectsIntroducer = Object.hasOwn(value, "introducerId");
  const selectedId = String(selectsIntroducer ? value.introducerId || "" : before?.introducerId || "").trim() || undefined;
  const selectedIntroducer = await loadIntroducer(selectedId);
  if (month && selectsIntroducer && selectedId && !selectedIntroducer) {
    throw new Error("選択された紹介者データが見つかりません。紹介者を選び直してください。");
  }
  const selectedFees = normalizeCastAdvisoryFees(value, before, selectedId, selectedIntroducer);
  const { entryPlanEdit, entryInstallments: _rawPlan, ...record } = value;
  if (value.status === "trial" && entryPlanEdit?.mode === "split") throw new Error("体入中は入店顧問料を設定できません。");
  const entryInstallments = await prepareCastInstallments(before, entryPlanEdit, hiredMonth, month, selectedIntroducer, selectsIntroducer);
  if (entryInstallments) selectedFees.entryAdvisoryFee = 0;
  const monthlyIntroducers = month && selectsIntroducer
    ? {
      ...before?.monthlyIntroducers,
      [month]: selectedIntroducer
        ? introducerTermsSnapshot({
          ...selectedFees,
          entryAdvisoryFee: month === hiredMonth ? selectedFees.entryAdvisoryFee : 0,
        }, selectedIntroducer)
        : false as const,
    }
    : before?.monthlyIntroducers;
  // 従来の入店顧問料は採用月に一度だけ記録する。
  const hireState = month && before && selectsIntroducer && month === hiredMonth
    ? (await get(rootRef(`accountingMonthStates/${month}`))).val() as AccountingMonthState | null
    : null;
  const updatesLegacyIntroducer = !month || !before
    || (selectsIntroducer && month === hiredMonth && (!hireState || hireState.status === "open"));
  const introducerId = updatesLegacyIntroducer ? selectedId : before?.introducerId;
  const advisoryFees = updatesLegacyIntroducer ? selectedFees : {
    attendanceAdvisoryFee: before?.attendanceAdvisoryFee,
    entryAdvisoryFee: before?.entryAdvisoryFee,
  };
  const introducer = updatesLegacyIntroducer ? selectedIntroducer
    : selectedId === before?.introducerId ? selectedIntroducer : await loadIntroducer(before?.introducerId);
  const proposed = clean({
    ...withoutInternalFields(before || {}), ...withoutInternalFields(record), id, name, legalName, hourlyRates, introducerId,
    trialHourlyRate: before?.status === "trial" ? before.trialHourlyRate : requestedTrialRate,
    trialHourlyRates, trialDailyRates: before?.trialDailyRates, trialMonthKey: trialMonthKey(before, value), monthlyIntroducers,
    ...advisoryFees, entryInstallments,
    entryAdvisoryFee: entryInstallments ? 0 : advisoryFees.entryAdvisoryFee,
    note: value.note ?? "",
    createdAt: before?.createdAt || timestamp, updatedAt: nextEventTimestamp(timestamp, before?.updatedAt),
    previousUpdatedAt: before?.updatedAt,
  }) as CastRecord;
  const entryEventPlan = await prepareEntryEventPlan(before, proposed, introducer, user, month);
  const introducerMonthEventPlan = month ? {} : await prepareIntroducerReassignmentPlan(before, proposed, introducer, timestamp, user);
  if (Object.keys(introducerMonthEventPlan).length) assertIntroducerMonthBoundarySafe(serverClock.milliseconds);
  const hasAtomicFinancialEventPlan = Object.keys(entryEventPlan).length > 0
    || Object.keys(introducerMonthEventPlan).length > 0;
  const oldClaim = before?.status === "active" ? claimKey(before.name) : "";
  const newClaim = value.status === "active" ? claimKey(name) : "";
  let newClaimHandle: ClaimHandle | undefined;
  if (newClaim) {
    const duplicate = asArray<CastRecord & { deletedAt?: string }>(allSnapshot.val()).some((row) => !row.deletedAt && row.id !== id && row.status === "active" && String(row.name || "").trim() === name);
    if (duplicate) throw new Error("同じキャスト名の在籍キャストは登録できません。");
    try {
      newClaimHandle = await acquireCastNameClaim(newClaim, id);
    } catch (error) {
      throw claimAcquisitionError(error, "同じキャスト名の在籍キャストは登録できません。");
    }
  }
  let castAndIntroducerSavedAtomically = false;
  try {
    if (hasAtomicFinancialEventPlan) {
      if (Object.keys(introducerMonthEventPlan).length) {
        const writeClock = await firebaseServerNow();
        if (japanMonthFromTimestamp(writeClock.timestamp) !== japanMonthFromTimestamp(timestamp)) {
          throw new Error("紹介者条件の保存中に月が変わりました。最新データを読み込んでからもう一度保存してください。");
        }
        assertIntroducerMonthBoundarySafe(writeClock.milliseconds);
      }
      await applyCastAndIntroducerPlansAtomically(
        id,
        clean(withoutInternalFields(proposed)) as Record<string, unknown>,
        entryEventPlan,
        introducerMonthEventPlan,
      );
      castAndIntroducerSavedAtomically = true;
    } else {
      await runReadyTransaction(rootRef(`casts/${id}`), (current) => {
        const existing = current as CastRecord | null;
        if (!value.id && existing && value.status === "trial") throw new Error(trialConflict);
        if (value.id && !existing) throw new Error("対象のキャストデータが見つかりません。最新データを読み込んでください。");
        if ((existing as (CastRecord & { deletedAt?: string }) | null)?.deletedAt) throw new Error("このキャストデータは削除されています。最新データを読み込んでください。");
        assertConversionUnlocked(existing as (CastRecord & ConversionLockCarrier) | null);
        assertFresh(existing, value.updatedAt);
        return clean(withoutInternalFields(proposed));
      }, { applyLocally: false });
    }
  } catch (error) {
    if (!(error instanceof AmbiguousCastAndIntroducerWriteError) && newClaimHandle) {
      await releasePendingClaim(newClaimHandle).catch(() => undefined);
    }
    throw error;
  }
  if (newClaimHandle) await commitClaimAfterEntitySaved(newClaimHandle, "キャスト");
  if (!castAndIntroducerSavedAtomically) {
    await applyEntryEventPlanAfterCastSaved(entryEventPlan);
  }
  if (oldClaim && oldClaim !== newClaim) await releaseClaimAfterEntitySaved("castNameClaims", oldClaim, id, "キャスト");
  return id;
}

export async function convertTrialCast(
  trialId: string,
  value: Partial<CastRecord> & Pick<CastRecord, "hiredAt"> & { entryPlanEdit?: EntryPlanEdit },
  user: User,
  month?: string,
) {
  await requireUser(user);
  const activeId = entityId("cast");
  // 体入→在籍化に伴う紹介者履歴も、端末時計ずれで別月へ入れない。
  const serverClock = await firebaseServerNow();
  const timestamp = serverClock.timestamp;
  const [trialSnapshot, allSnapshot] = await Promise.all([get(rootRef(`casts/${trialId}`)), get(rootRef("casts"))]);
  const initialTrial = trialSnapshot.val() as (CastRecord & ConversionLockCarrier) | null;
  if (!initialTrial || initialTrial.status !== "trial") throw new Error("体入キャストが見つかりません。");
  if (initialTrial.deletedAt) throw new Error("この体入キャストは削除されています。");
  if (initialTrial.convertedToCastId) throw new Error("この体入キャストはすでに在籍登録されています。");
  assertConversionUnlocked(initialTrial);
  assertFresh(initialTrial, value.updatedAt);
  const { entryPlanEdit, entryInstallments: _rawPlan, ...incoming } = withoutInternalFields(value);
  const name = String(incoming.name || initialTrial.name || "").trim();
  if (!name) throw new Error("キャスト名を入力してください。");
  const legalName = String(incoming.legalName || initialTrial.legalName || "").trim();
  if (!legalName) throw new Error("本名を入力してください。");
  const hiredAt = incoming.hiredAt || "";
  if (!validDate(hiredAt)) throw new Error("採用日が正しくありません。");
  const hiredMonth = hiredAt.slice(0, 7);
  if (month !== undefined && month !== hiredMonth) throw new Error("対象月は採用月にしてください。");
  const lastTrial = latestTrialDate(initialTrial);
  if (lastTrial && hiredAt < lastTrial) throw new Error("採用日は最終体入日以降にしてください。");
  validateCastPaySetting("active", incoming.hourlyRates || {}, incoming.trialHourlyRate);
  if (Object.keys(incoming.hourlyRates || {}).some((month) => month < hiredAt.slice(0, 7))) throw new Error("採用月より前の月度時給は登録できません。");
  const casts = asArray<CastRecord>(allSnapshot.val());
  if (casts.some((row) => !row.deletedAt && row.status === "active" && String(row.name || "").trim() === name)) {
    throw new Error("同じキャスト名の在籍キャストは登録できません。");
  }
  const sameMonthReentry = initialTrial.trialDate?.startsWith(`${hiredMonth}-`) && casts.some((row) =>
    row.deletedAt && row.entryCancelledAt && row.convertedFromTrialId === trialId);
  let conversionLock: ConversionLockHandle<CastRecord> | undefined;
  let nameClaimHandle: ClaimHandle | undefined;
  try {
    conversionLock = await acquireConversionLock<CastRecord>(
      `casts/${trialId}`,
      value.updatedAt,
      (row) => row.convertedToCastId,
      "体入キャストが見つかりません。",
      user,
    );
    const trial = conversionLock.record;
    if (trial.deletedAt) throw new Error("この体入キャストは削除されています。");
    if (hiredAt < (latestTrialDate(trial) || "")) throw new Error("採用日は最終体入日以降にしてください。");
    const introducerId = String(Object.hasOwn(incoming, "introducerId") ? incoming.introducerId || "" : trial.introducerId || "").trim() || undefined;
    const introducer = await loadIntroducer(introducerId);
    const advisoryFees = normalizeCastAdvisoryFees({ ...incoming, status: "active" }, trial, introducerId, introducer);
    const entryInstallments = await prepareCastInstallments(null, entryPlanEdit, hiredMonth, month, introducer, true);
    if (entryInstallments) advisoryFees.entryAdvisoryFee = 0;
    const monthlyIntroducers = month ? {
      [month]: introducer ? introducerTermsSnapshot(advisoryFees, introducer) : false as const,
    } : undefined;
    const proposed = clean({
      ...withoutInternalFields(trial), ...incoming, id: activeId, name, legalName, status: "active",
      hourlyRates: incoming.hourlyRates || {}, introducerId, ...advisoryFees, entryInstallments,
      trialHourlyRates: undefined, trialDailyRates: undefined, trialMonthKey: undefined, monthlyIntroducers,
      convertedFromTrialId: trialId, convertedToCastId: undefined, departedAt: undefined,
      createdAt: timestamp, updatedAt: timestamp, previousUpdatedAt: undefined,
    }) as CastRecord;
    const entryEventPlan = await prepareEntryEventPlan(null, proposed, introducer, user, month);
    const introducerMonthEventPlan = month ? {} : await prepareConvertedCastIntroducerMonthPlan(trialId, proposed, introducer, timestamp, user);
    if (Object.keys(introducerMonthEventPlan).length) assertIntroducerMonthBoundarySafe(serverClock.milliseconds);
    try {
      nameClaimHandle = await acquireCastNameClaim(claimKey(name), activeId);
    } catch (error) {
      throw claimAcquisitionError(error, "同じキャスト名の在籍キャストは登録できません。");
    }
    await assertConversionLockOwned(conversionLock);
    if (Object.keys(introducerMonthEventPlan).length) {
      const writeClock = await firebaseServerNow();
      if (japanMonthFromTimestamp(writeClock.timestamp) !== japanMonthFromTimestamp(timestamp)) {
        throw new Error("在籍化の保存中に月が変わりました。最新データを読み込んでからもう一度実行してください。");
      }
      assertIntroducerMonthBoundarySafe(writeClock.milliseconds);
    }
    // 取消後に体入として確定した月のバックを再計上するには、先に確定解除が必要。
    if (sameMonthReentry) await assertMonthOpen(hiredMonth);
    const storedActive = clean(withoutInternalFields(proposed)) as Record<string, unknown>;
    const conversionPlan = {
      [`casts/${activeId}`]: {
        ...storedActive,
      },
      [`casts/${trialId}/convertedToCastId`]: activeId,
      [`casts/${trialId}/updatedAt`]: timestamp,
      [`casts/${trialId}/previousUpdatedAt`]: trial.updatedAt,
      [`casts/${trialId}/conversionLock`]: null,
      ...entryEventPlan,
      ...introducerMonthEventPlan,
    };
    await applyConversionPlanWithVerification(
      conversionPlan,
      () => conversionPlanApplied(
        `casts/${activeId}`,
        storedActive,
        `casts/${trialId}`,
        "convertedToCastId",
        activeId,
        entryEventPlan,
        introducerMonthEventPlan,
      ),
    );
  } catch (error) {
    // 保存結果自体を確認できない通信障害では、成功済みデータのclaimを誤って解放しない。
    // 排他情報はTTLで自動失効し、再読込後に実データを確認できる。
    if (!(error instanceof AmbiguousConversionWriteError)) {
      if (nameClaimHandle) await releasePendingClaim(nameClaimHandle).catch(() => undefined);
      if (conversionLock) await releaseConversionLock(conversionLock).catch(() => undefined);
    }
    throw error;
  }
  if (nameClaimHandle) await commitClaimAfterEntitySaved(nameClaimHandle, "在籍キャスト");
  return activeId;
}

export async function cancelCastConversion(activeId: string, expectedUpdatedAt: string, user: User) {
  await requireUser(user);
  const activePath = `casts/${activeId}`;
  const initial = (await get(rootRef(activePath))).val() as CastRecord | null;
  if (!initial || initial.status !== "active" || initial.deletedAt || !initial.convertedFromTrialId || !validDate(initial.hiredAt)) {
    throw new Error("元の体入登録がある在籍キャストだけ入店を取り消せます。");
  }
  assertFresh(initial, expectedUpdatedAt);
  const month = initial.hiredAt!.slice(0, 7);
  const trialPath = `casts/${initial.convertedFromTrialId}`;
  const lock = await acquireCashManagementLock(activeId, "cancelCastConversion", user, month);
  try {
    const [activeSnapshot, trialSnapshot, history, entryEvents, monthStates] = await Promise.all([
      get(rootRef(activePath)), get(rootRef(trialPath)), get(rootRef("history")), get(rootRef("introducerEntryEvents")),
      get(rootRef("accountingMonthStates")),
    ]);
    const active = activeSnapshot.val() as (CastRecord & ConversionLockCarrier) | null;
    const trial = trialSnapshot.val() as (CastRecord & ConversionLockCarrier) | null;
    if (!active || active.status !== "active" || active.deletedAt
      || active.hiredAt !== initial.hiredAt || active.convertedFromTrialId !== initial.convertedFromTrialId) {
      throw new Error("在籍キャストが更新されています。最新データを読み込んでください。");
    }
    assertFresh(active, expectedUpdatedAt);
    if (!trial || trial.status !== "trial" || trial.deletedAt || trial.convertedToCastId !== activeId) {
      throw new Error("元の体入登録を確認できないため入店を取り消せません。");
    }
    assertConversionUnlocked(active);
    assertConversionUnlocked(trial);
    if (castHasApprovedRegularWork(asArray<DailyClosing>(history.val()).map(normalizeDailyClosing), activeId)) {
      throw new Error("承認済みの在籍勤務があるため入店を取り消せません。");
    }
    const eventMonths = Object.entries((entryEvents.val() || {}) as Record<string, Record<string, IntroducerEntryEvent>>)
      .filter(([eventMonth, entries]) => isCastMonth(eventMonth) && Number(entries?.[activeId]?.amount) > 0)
      .map(([eventMonth]) => eventMonth);
    const states = (monthStates.val() || {}) as Record<string, AccountingMonthState>;
    const laterClosed = Object.entries(states).filter(([key, state]) => isCastMonth(key) && key > month && state?.status === "closed");
    const rosterMonths = await Promise.all(laterClosed.map(async ([key, state]) => {
      const revision = state.currentSnapshotRevision;
      if (!Number.isSafeInteger(revision) || Number(revision) <= 0) {
        throw new Error(`${key}月度の現在の確定版を確認できません。最新データを読み込んでください。`);
      }
      const snapshot = await get(rootRef(`accountingMonthSnapshots/${key}/${revision}/castSalesRankingRoster`));
      const roster = normalizeCastSalesRankingRoster(snapshot.val());
      return roster?.entries.some((entry) => entry.id === activeId) ? [key] : [];
    }));
    const lockedMonths = [...new Set([month, ...eventMonths, ...rosterMonths.flat(), ...(active.entryInstallments?.order ?? [])])]
      .filter((key) => states[key] && states[key].status !== "open").sort();
    if (lockedMonths.length) {
      throw new Error(`${lockedMonths.map((key) => key + "月度").join("、")}は月次確定処理中または確定済みです。先に月次確定を解除してください。`);
    }
    await assertCashManagementLockOwned(lock);
    const timestamp = nextEventTimestamp(now(), active.updatedAt);
    await applyConversionPlanWithVerification({
      [`${activePath}/entryCancelledAt`]: timestamp,
      [`${activePath}/entryCancellationToken`]: lock.token,
      [`${activePath}/deletedAt`]: timestamp,
      [`${activePath}/deletedBy`]: user.uid,
      [`${activePath}/previousUpdatedAt`]: active.updatedAt,
      [`${activePath}/updatedAt`]: timestamp,
      [`${trialPath}/convertedToCastId`]: null,
      [`${trialPath}/previousUpdatedAt`]: trial.updatedAt,
      [`${trialPath}/updatedAt`]: nextEventTimestamp(timestamp, trial.updatedAt),
    }, async () => {
      const [savedActive, savedTrial] = await Promise.all([get(rootRef(activePath)), get(rootRef(trialPath))]);
      return savedActive.val()?.entryCancellationToken === lock.token
        && savedTrial.val()?.convertedToCastId !== activeId;
    }, "入店取消");
    await releaseClaimAfterEntitySaved("castNameClaims", claimKey(active.name), activeId, "入店取消");
  } finally {
    await releaseCashManagementLock(lock).catch(() => undefined);
  }
}

export async function departCast(id: string, date: string, expectedUpdatedAt: string, user: User) {
  await requireUser(user);
  if (!validDate(date)) throw new Error("退店日はYYYY-MM-DD形式の実在する日付で入力してください。");
  const month = date.slice(0, 7);
  const clock = await firebaseServerNow();
  const lockRef = rootRef("castDepartureLock");
  const token = secureRandomUUID();
  const lock = { month, token, owner: user.uid, expiresAt: clock.milliseconds + 60_000 };
  await runReadyTransaction(lockRef, (current) => {
    if (current && current.expiresAt > clock.milliseconds) {
      throw new Error("別の退店登録を処理しています。少し待ってから再試行してください。");
    }
    return lock;
  }, { applyLocally: false });

  let departed: CastRecord;
  try {
    // 同月の承認処理と直列化し、一覧を開いた後に確定した勤務も確認する。
    const [history, casts] = await Promise.all([get(rootRef("history")), get(rootRef("casts"))]);
    const closings = asArray<DailyClosing>(history.val()).map(normalizeDailyClosing);
    if (castHasApprovedWork(closings, asArray<CastRecord>(casts.val()), month, id)) {
      throw new Error(`${month}月度には承認済みの勤務実績があるため、退店登録できません。`);
    }
    const states = casts.val()?.[id]?.entryInstallments ? await entryPlanStates() : {};
    const result = await runReadyTransaction(rootRef(`casts/${id}`), (current) => {
      const existing = current as (CastRecord & ConversionLockCarrier) | null;
      if (!existing || existing.status !== "active" || existing.deletedAt) throw new Error("在籍キャストが見つかりません。最新データを読み込んでください。");
      assertConversionUnlocked(existing);
      assertFresh(existing, expectedUpdatedAt);
      if (existing.hiredAt && date < existing.hiredAt) throw new Error("退店日は採用日以降にしてください。");
      return clean({
        ...withoutInternalFields(existing), status: "departed", departedAt: date, departureLockToken: token,
        entryInstallments: existing.entryInstallments && setDepartureOnPlan(existing.entryInstallments, month, states),
        previousUpdatedAt: existing.updatedAt, updatedAt: nextEventTimestamp(clock.timestamp, existing.updatedAt),
      });
    }, { applyLocally: false });
    const saved = result.snapshot.val() as CastRecord | null;
    if (!saved) throw new Error("退店登録を完了できませんでした。最新データを読み込んでください。");
    departed = saved;
  } finally {
    await runReadyTransaction(lockRef, (current) => current?.token === token ? null : undefined,
      { applyLocally: false }).catch(() => undefined);
  }
  await releaseClaimAfterEntitySaved("castNameClaims", claimKey(departed.name), id, "キャスト退店");
}
export async function restoreCast(id: string, expectedUpdatedAt: string, user: User) {
  await requireUser(user);
  const timestamp = now();
  const [targetSnapshot, allSnapshot] = await Promise.all([get(rootRef(`casts/${id}`)), get(rootRef("casts"))]);
  const target = targetSnapshot.val() as CastRecord | null;
  if (!target || target.status !== "departed") throw new Error("退店キャストが見つかりません。");
  assertFresh(target, expectedUpdatedAt);
  const states = target.entryInstallments ? await entryPlanStates() : {};
  if (asArray<CastRecord & { deletedAt?: string }>(allSnapshot.val()).some((row) => !row.deletedAt && row.id !== id && row.status === "active" && String(row.name || "").trim() === String(target.name || "").trim())) {
    throw new Error("同じキャスト名の在籍キャストがいるため、退店取消できません。");
  }
  const nameClaim = claimKey(target.name);
  let nameClaimHandle: ClaimHandle | undefined;
  try {
    nameClaimHandle = await acquireCastNameClaim(nameClaim, id);
  } catch (error) {
    throw claimAcquisitionError(error, "同じキャスト名の在籍キャストがいるため、退店取消できません。");
  }
  try {
    await runReadyTransaction(rootRef(`casts/${id}`), (current) => {
      const existing = current as CastRecord | null;
      if (!existing || existing.status !== "departed") throw new Error("退店キャストが更新されています。最新データを読み込んでください。");
      assertConversionUnlocked(existing as CastRecord & ConversionLockCarrier);
      assertFresh(existing, expectedUpdatedAt);
      const restored = { ...withoutInternalFields(existing), status: "active" as const, previousUpdatedAt: existing.updatedAt, updatedAt: nextEventTimestamp(timestamp, existing.updatedAt) };
      if (existing.entryInstallments) restored.entryInstallments = setDepartureOnPlan(existing.entryInstallments, undefined, states);
      delete restored.departedAt;
      delete restored.departureLockToken;
      return restored;
    }, { applyLocally: false });
  } catch (error) {
    if (nameClaimHandle) await releasePendingClaim(nameClaimHandle).catch(() => undefined);
    throw error;
  }
  if (nameClaimHandle) await commitClaimAfterEntitySaved(nameClaimHandle, "退店取消後のキャスト");
}
export async function deleteCast(id: string, expectedUpdatedAt: string, user: User) {
  await requireUser(user);
  const existing = (await get(rootRef(`casts/${id}`))).val() as CastRecord | null;
  if (!existing) return;
  if (existing.deletedAt) return;
  assertConversionUnlocked(existing as CastRecord & ConversionLockCarrier);
  assertFresh(existing, expectedUpdatedAt);
  const deletedAt = now();
  await runReadyTransaction(rootRef(`casts/${id}`), (current) => {
    const row = current as (CastRecord & ConversionLockCarrier) | null;
    if (!row) throw new Error("このキャストデータはすでに削除されています。");
    if (row.deletedAt) return row;
    assertConversionUnlocked(row);
    assertFresh(row, expectedUpdatedAt);
    return clean({ ...withoutInternalFields(row), deletedAt, deletedBy: user.uid, previousUpdatedAt: row.updatedAt, updatedAt: deletedAt });
  }, { applyLocally: false });
  if (existing.status === "active") await releaseClaimAfterEntitySaved("castNameClaims", claimKey(existing.name), id, "キャスト削除");
}

export async function saveStaff(value: Partial<StaffRecord> & Pick<StaffRecord, "name" | "status">, user: User, storeDate?: string, knownTrialIds: readonly string[] = []) {
  await requireUser(user, storeDate !== undefined ? ["shop", "op"] : undefined);
  if (storeDate !== undefined) await assertStoreTrialRegistration(value, storeDate);
  const id = value.id || (value.status === "trial" && validDate(value.trialDate)
    ? await newTrialId("staff", value.name, value.trialDate!, asArray<StaffRecord>((await get(rootRef("staff"))).val()), knownTrialIds)
    : entityId("staff"));
  const timestamp = now();
  await runReadyTransaction(rootRef(`staff/${id}`), (current) => {
    const existing = current as (StaffRecord & ConversionLockCarrier) | null;
    if (!value.id && existing && value.status === "trial") throw new Error(trialConflict);
    if (value.id && !existing) throw new Error("対象のスタッフデータが見つかりません。最新データを読み込んでください。");
    if (existing?.deletedAt) throw new Error("このスタッフデータは削除されています。最新データを読み込んでください。");
    assertConversionUnlocked(existing);
    assertFresh(existing, value.updatedAt);
    const name = value.name.trim();
    if (!name) throw new Error("スタッフ名を入力してください。");
    const employmentType = value.employmentType ?? existing?.employmentType;
    if (employmentType !== undefined && employmentType !== "employee") throw new Error("スタッフの区分が正しくありません。");
    if (existing && employmentType !== existing.employmentType) throw new Error("社員とアルバイトの区分は変更できません。別のスタッフとして登録してください。");
    if (value.status === "active" && !validDate(value.hiredAt || existing?.hiredAt)) throw new Error("採用日が正しくありません。");
    if (value.status === "trial" && !validDate(value.trialDate || existing?.trialDate)) throw new Error("体入日が正しくありません。");
    if (value.status === "departed" && (!validDate(value.hiredAt || existing?.hiredAt) || !validDate(value.departedAt || existing?.departedAt))) throw new Error("採用日または退店日が正しくありません。");
    if (value.status === "departed" && String(value.departedAt || existing?.departedAt) < String(value.hiredAt || existing?.hiredAt)) throw new Error("退店日は採用日以降にしてください。");
    if (employmentType === "employee") {
      if (value.status === "trial") throw new Error("社員を体入スタッフとして登録することはできません。");
      if (["hourlyRate", "hourlyRates", "trialHourlyRate", "trialDailyRates", "trialDate", "convertedFromTrialId", "convertedToStaffId"]
        .some((key) => value[key as keyof StaffRecord] !== undefined || existing?.[key as keyof StaffRecord] !== undefined)) {
        throw new Error("社員には時給・体入・給与計算の設定は登録できません。");
      }
      return clean({ ...withoutInternalFields(existing || {}), ...withoutInternalFields(value), employmentType,
        name, note: value.note ?? existing?.note ?? "", createdAt: existing?.createdAt || timestamp, updatedAt: timestamp });
    }
    const convertedFromTrialId = value.convertedFromTrialId ?? existing?.convertedFromTrialId;
    if (existing?.status === "trial" && value.status !== "trial") throw new Error("体入スタッフの入店は体入からの入店登録で行ってください。");
    assertTrialMasterEdit(existing, value);
    const hiredAt = value.hiredAt ?? existing?.hiredAt;
    const trialDate = value.trialDate ?? existing?.trialDate;
    const conversionDatesChanged = !existing
      || convertedFromTrialId !== existing.convertedFromTrialId
      || hiredAt !== existing.hiredAt
      || trialDate !== existing.trialDate;
    if (value.status !== "trial" && convertedFromTrialId && conversionDatesChanged
      && !isStaffHireDateAfterTrial(trialDate, hiredAt)) {
      throw new Error("採用日は体入日の翌日以降にしてください。");
    }
    if (existing && value.hourlyRate !== undefined && value.hourlyRate !== existing.hourlyRate) {
      throw new Error("スタッフ時給は月度時給から変更してください。最新画面を読み込んでください。");
    }
    if (value.hourlyRates !== undefined && (!value.hourlyRates
      || Array.isArray(value.hourlyRates) || typeof value.hourlyRates !== "object")) {
      throw new Error("スタッフの月度時給の形式が正しくありません。");
    }
    const baseline = existing?.status !== "trial" && existing ? staffMonthlyRates(existing) : {};
    const hourlyRates = value.status === "trial" ? undefined
      : value.hourlyRates === undefined && Object.keys(baseline).length === 0 ? undefined
      : { ...baseline, ...(value.hourlyRates || {}) };
    // 単一単価だけの旧画面から新規在籍登録や単価変更を行わせない。
    if (!existing && value.status !== "trial" && !value.hourlyRates) {
      throw new Error("スタッフの月度時給を入力してください。最新画面を読み込んでください。");
    }
    validateStaffMonthlyPaySetting(
      value.status,
      hourlyRates,
      value.trialHourlyRate ?? existing?.trialHourlyRate,
      hiredAt,
      existing,
    );
    return clean({ ...withoutInternalFields(existing || {}), ...withoutInternalFields(value), hourlyRates,
      trialHourlyRate: existing?.status === "trial" ? existing.trialHourlyRate : value.trialHourlyRate ?? existing?.trialHourlyRate,
      trialDailyRates: existing?.trialDailyRates, trialMonthKey: trialMonthKey(existing, value),
      // 旧単価は移行前の参照値。月度変更で書き換えない。
      hourlyRate: existing?.hourlyRate ?? value.hourlyRate,
      name, note: value.note ?? "", createdAt: existing?.createdAt || timestamp, updatedAt: timestamp });
  }, { applyLocally: false });
  return id;
}

export async function convertTrialStaff(trialId: string, value: Partial<StaffRecord> & Pick<StaffRecord, "hiredAt">, user: User) {
  await requireUser(user);
  const activeId = entityId("staff");
  const timestamp = now();
  const initialTrial = (await get(rootRef(`staff/${trialId}`))).val() as (StaffRecord & ConversionLockCarrier) | null;
  if (!initialTrial || initialTrial.status !== "trial" || initialTrial.deletedAt) throw new Error("体入スタッフが見つかりません。");
  if (initialTrial.convertedToStaffId) throw new Error("この体入スタッフはすでに在籍登録されています。");
  assertConversionUnlocked(initialTrial);
  assertFresh(initialTrial, value.updatedAt);
  const incoming = withoutInternalFields(value);
  if (incoming.employmentType !== undefined) throw new Error("体入スタッフを社員へ変更することはできません。社員を新規登録してください。");
  const hiredAt = incoming.hiredAt || "";
  if (!validDate(hiredAt)) throw new Error("採用日が正しくありません。");
  if (!isStaffHireDateAfterTrial(latestTrialDate(initialTrial), hiredAt)) throw new Error("採用日は最終体入日の翌日以降にしてください。");
  validateStaffMonthlyPaySetting("active", incoming.hourlyRates, initialTrial.trialHourlyRate, hiredAt);
  const name = String(incoming.name || initialTrial.name || "").trim();
  if (!name) throw new Error("スタッフ名を入力してください。");
  let conversionLock: ConversionLockHandle<StaffRecord> | undefined;
  try {
    conversionLock = await acquireConversionLock<StaffRecord>(
      `staff/${trialId}`,
      value.updatedAt,
      (row) => row.convertedToStaffId,
      "体入スタッフが見つかりません。",
      user,
    );
    const trial = conversionLock.record;
    if (trial.deletedAt) throw new Error("この体入スタッフは削除されています。");
    if (!isStaffHireDateAfterTrial(latestTrialDate(trial), hiredAt)) throw new Error("採用日は最終体入日の翌日以降にしてください。");
    await assertConversionLockOwned(conversionLock);
    const storedActive = clean({
      ...withoutInternalFields(trial), ...incoming, name, status: "active", trialDate: latestTrialDate(trial), convertedFromTrialId: trialId,
      trialHourlyRate: trial.trialHourlyRate, trialDailyRates: undefined, trialMonthKey: undefined,
      convertedToStaffId: undefined, departedAt: undefined, createdAt: timestamp, updatedAt: timestamp,
    }) as Record<string, unknown>;
    const conversionPlan = {
      [`staff/${activeId}`]: storedActive,
      [`staff/${trialId}/convertedToStaffId`]: activeId,
      [`staff/${trialId}/updatedAt`]: timestamp,
      [`staff/${trialId}/conversionLock`]: null,
    };
    await applyConversionPlanWithVerification(
      conversionPlan,
      () => conversionPlanApplied(
        `staff/${activeId}`,
        storedActive,
        `staff/${trialId}`,
        "convertedToStaffId",
        activeId,
      ),
    );
  } catch (error) {
    if (!(error instanceof AmbiguousConversionWriteError) && conversionLock) {
      await releaseConversionLock(conversionLock).catch(() => undefined);
    }
    throw error;
  }
  return activeId;
}

export async function departStaff(id: string, date: string, expectedUpdatedAt: string, user: User) {
  await requireUser(user);
  if (!validDate(date)) throw new Error("退店日はYYYY-MM-DD形式の実在する日付で入力してください。");
  const timestamp = now();
  await runReadyTransaction(rootRef(`staff/${id}`), (current) => {
    const existing = current as (StaffRecord & ConversionLockCarrier) | null;
    if (!existing || existing.status !== "active" || existing.deletedAt) throw new Error("在籍スタッフが見つかりません。最新データを読み込んでください。");
    assertConversionUnlocked(existing);
    assertFresh(existing, expectedUpdatedAt);
    if (existing.hiredAt && date < existing.hiredAt) throw new Error("退店日は採用日以降にしてください。");
    return clean({ ...withoutInternalFields(existing), status: "departed", departedAt: date, updatedAt: timestamp });
  }, { applyLocally: false });
}
export async function restoreStaff(id: string, expectedUpdatedAt: string, user: User) {
  await requireUser(user);
  const timestamp = now();
  await runReadyTransaction(rootRef(`staff/${id}`), (current) => {
    const existing = current as (StaffRecord & ConversionLockCarrier) | null;
    if (!existing || existing.status !== "departed" || existing.deletedAt) throw new Error("退店スタッフが見つかりません。最新データを読み込んでください。");
    assertConversionUnlocked(existing);
    assertFresh(existing, expectedUpdatedAt);
    return clean({ ...withoutInternalFields(existing), status: "active", departedAt: undefined, updatedAt: timestamp });
  }, { applyLocally: false });
}
export async function deleteStaff(id: string, expectedUpdatedAt: string, user: User) {
  await requireUser(user);
  const deletedAt = now();
  await runReadyTransaction(rootRef(`staff/${id}`), (current) => {
    const existing = current as (StaffRecord & ConversionLockCarrier) | null;
    if (!existing) return null;
    if (existing.deletedAt) return existing;
    assertConversionUnlocked(existing);
    assertFresh(existing, expectedUpdatedAt);
    return clean({ ...withoutInternalFields(existing), deletedAt, deletedBy: user.uid, updatedAt: deletedAt });
  }, { applyLocally: false });
}

export async function saveDriver(value: Partial<DriverRecord> & Pick<DriverRecord, "name" | "hiredAt" | "dailyRate" | "status">, user: User) {
  await requireUser(user);
  const id = value.id || entityId("driver");
  const timestamp = now();
  await runReadyTransaction(rootRef(`drivers/${id}`), (current) => {
    const existing = current as DriverRecord | null;
    if (value.id && !existing) throw new Error("対象のドライバーデータが見つかりません。最新データを読み込んでください。");
    assertFresh(existing, value.updatedAt);
    if (!value.name.trim()) throw new Error("ドライバー名を入力してください。");
    if (!validDate(value.hiredAt)) throw new Error("採用日が正しくありません。");
    if (value.departedAt !== undefined && !validDate(value.departedAt)) throw new Error("退店日が正しくありません。");
    if (value.departedAt && value.departedAt < value.hiredAt) throw new Error("退店日は採用日以降にしてください。");
    validateDriverPaySetting(value.dailyRate, existing);
    return clean({ ...existing, ...withoutId(value), name: value.name.trim(), note: value.note ?? "", createdAt: existing?.createdAt || timestamp, updatedAt: timestamp });
  }, { applyLocally: false });
  return id;
}
export async function deleteDriver(id: string, expectedUpdatedAt: string, user: User) {
  await requireUser(user);
  await runReadyTransaction(rootRef(`drivers/${id}`), (current) => {
    const existing = current as DriverRecord | null;
    if (!existing) return null;
    assertFresh(existing, expectedUpdatedAt);
    return null;
  }, { applyLocally: false });
}

export async function saveIntroducer(value: Partial<IntroducerRecord> & Pick<IntroducerRecord, "name" | "feeType">, user: User) {
  await requireUser(user);
  const id = value.id || entityId("introducer");
  const timestamp = now();
  await runReadyTransaction(rootRef(`introducers/${id}`), (current) => {
    const existing = current as IntroducerRecord | null;
    if (value.id && !existing) throw new Error("対象の紹介者データが見つかりません。最新データを読み込んでください。");
    assertFresh(existing, value.updatedAt);
    if (!value.name.trim()) throw new Error("紹介者名を入力してください。");
    return clean({ ...existing, ...withoutId(value), name: value.name.trim(), note: value.note ?? "", attendanceAdvisoryEnabled: Boolean(value.attendanceAdvisoryEnabled), entryAdvisoryEnabled: Boolean(value.entryAdvisoryEnabled), createdAt: existing?.createdAt || timestamp, updatedAt: timestamp });
  }, { applyLocally: false });
  return id;
}
export async function deleteIntroducer(
  id: string,
  expectedUpdatedAt: string,
  expectedLinkedCasts: IntroducerDeletionLinkedCastRevision[],
  user: User,
) {
  await requireUser(user);
  const deletionLock = await acquireIntroducerDeletionLock(id, user);
  let lockReleasedWithDelete = false;
  try {
    // ロックをFirebaseが確定した時刻を削除イベント・削除月の共通基準にする。
    const timestamp = new Date(deletionLock.acquiredAtMs).toISOString();
    // ロックTTLより先に月が変わる場合は、イベントpathと実保存月が割れ得るため開始しない。
    assertIntroducerMonthBoundarySafe(deletionLock.acquiredAtMs, INTRODUCER_DELETION_LOCK_TTL_MS);
    const deletionMonth = japanMonthFromTimestamp(timestamp);
    const [introducerSnapshot, castsSnapshot, eventsSnapshot, statesSnapshot, monthEventsSnapshot] = await Promise.all([
      get(rootRef(`introducers/${id}`)),
      get(rootRef("casts")),
      get(rootRef("introducerEntryEvents")),
      get(rootRef("accountingMonthStates")),
      get(rootRef(`introducerMonthEvents/${deletionMonth}`)),
    ]);
    const existing = introducerSnapshot.val() as IntroducerRecord | null;
    if (!existing) return;
    assertFresh(existing, expectedUpdatedAt);
    const allCasts = asArray<CastRecord>(castsSnapshot.val());
    const affected = castsForIntroducerDeletion(allCasts, id, deletionMonth);
    if (introducerDeletionLinkedCastSignature(affected) !== introducerDeletionLinkedCastSignature(expectedLinkedCasts)) {
      throw new Error("紐づくキャストが更新されています。最新データを読み込み、対象者を確認してから紹介者を削除してください。");
    }

    // 旧形式の削除イベントは従来の直接紐付けだけに記録。月度設定は紹介者ID別の削除記録を参照する。
    const linkedCasts = allCasts.filter((cast) => !cast.deletedAt && cast.introducerId === id);
    const events = (eventsSnapshot.val() || {}) as Record<string, Record<string, IntroducerEntryEvent>>;
    const states = (statesSnapshot.val() || {}) as Record<string, AccountingMonthState>;
    const eventPlan: EntryEventPlan = {};
    const referencedCasts = allCasts.filter((cast) => !cast.deletedAt && cast.introducerId === id
      && validDate(cast.hiredAt) && Number(cast.entryAdvisoryFee || 0) > 0);
    for (const cast of referencedCasts) {
      const month = cast.hiredAt!.slice(0, 7);
      const event = events[month]?.[cast.id];
      let castUpdatedMonth = "";
      try {
        castUpdatedMonth = japanMonthFromTimestamp(cast.updatedAt);
      } catch {
        // マスタ読込時にも形式を検証するが、削除処理では不正値を現在月扱いして
        // 過去の有効な入店顧問料履歴を上書きしない。
      }
      const historicalEventIsValid = Boolean(event
        && event.id === cast.id
        && event.castId === cast.id
        && event.hiredAt === cast.hiredAt
        && Number.isFinite(Number(event.amount))
        && Number(event.amount) > 0
        && Boolean(String(event.introducerId || "").trim())
        && Boolean(String(event.castName || "").trim())
        && Boolean(String(event.introducerName || "").trim()));
      // 入店顧問料は採用月の一回限りの履歴。後月に現在の紹介者や顧問料を
      // 変更していても、採用月に保存済みの有効なイベントを現在値で置換しない。
      if (castUpdatedMonth > month && historicalEventIsValid) continue;
      const eventMatches = event
        && event.id === cast.id
        && event.castId === cast.id
        && event.hiredAt === cast.hiredAt
        && event.introducerId === id
        && Number(event.amount) === Number(cast.entryAdvisoryFee)
        && Boolean(String(event.castName || "").trim())
        && Boolean(String(event.introducerName || "").trim());
      if (eventMatches) continue;
      const existsInAnotherMonth = Object.entries(events)
        .some(([eventMonth, rows]) => eventMonth !== month && Boolean(rows?.[cast.id]));
      if (existsInAnotherMonth) {
        throw new Error(`${cast.name}の入店顧問料履歴が現在のマスタと一致しません。紹介者を削除する前に対象キャストを保存し直してください。`);
      }
      if (states[month] && states[month].status !== "open") {
        throw new Error(`${month}は月次確定処理中または確定済みで、${cast.name}の入店顧問料履歴を補完できません。先に月次確定を解除して対象キャストを保存してください。`);
      }
      const eventTimestamp = nextEventTimestamp(timestamp, event?.updatedAt);
      eventPlan[`introducerEntryEvents/${month}/${cast.id}`] = {
        id: cast.id,
        month,
        hiredAt: cast.hiredAt!,
        castId: cast.id,
        castName: cast.name,
        introducerId: id,
        introducerName: existing.name,
        feeType: existing.feeType,
        amount: Number(cast.entryAdvisoryFee),
        createdAt: event?.createdAt || timestamp,
        createdBy: event?.createdBy || user.uid,
        updatedAt: eventTimestamp,
        updatedBy: user.uid,
      };
    }

    const existingMonthEvents = (monthEventsSnapshot.val() || {}) as Record<string, IntroducerMonthEvent>;
    const introducerMonthEventPlan: IntroducerMonthEventPlan = {};
    for (const cast of linkedCasts) {
      const rawPrevious = existingMonthEvents[cast.id];
      const previous = rawPrevious ? normalizeIntroducerMonthEvent(rawPrevious, deletionMonth, cast.id) : undefined;
      if (rawPrevious && !previous) {
        throw new Error(`${cast.name}の紹介者削除履歴が不正です。Firebaseデータを確認してから削除してください。`);
      }
      const eventTimestamp = nextEventTimestamp(timestamp, previous?.updatedAt);
      introducerMonthEventPlan[`introducerMonthEvents/${deletionMonth}/${cast.id}`] = {
        id: cast.id,
        month: deletionMonth,
        castId: cast.id,
        castName: cast.name,
        state: "deleted",
        deletedIntroducerId: id,
        deletedIntroducerName: existing.name,
        deletedAt: eventTimestamp,
        deletedBy: user.uid,
        revision: Number(previous?.revision || 0) + 1,
        createdAt: previous?.createdAt || timestamp,
        createdBy: previous?.createdBy || user.uid,
        updatedAt: eventTimestamp,
        updatedAtMs: serverOrderTimestamp(),
        updatedBy: user.uid,
      };
    }
    await update(rootRef(), clean({
      ...eventPlan,
      ...introducerMonthEventPlan,
      [`introducerDeletionCommits/${id}`]: {
        id,
        introducerId: id,
        introducerName: existing.name,
        month: deletionMonth,
        token: deletionLock.token,
        owner: user.uid,
        deletedAtMs: deletionLock.acquiredAtMs,
        completedAt: timestamp,
        completedAtMs: serverOrderTimestamp(),
        ...(linkedCasts.length
          ? { linkedCastIds: Object.fromEntries(linkedCasts.map((cast) => [cast.id, true])) }
          : {}),
      },
      [`introducers/${id}`]: null,
      [`introducerDeletionLocks/${id}`]: null,
    }));
    lockReleasedWithDelete = true;
  } finally {
    if (!lockReleasedWithDelete) {
      await releaseIntroducerDeletionLock(id, deletionLock).catch(() => undefined);
    }
  }
}

export async function saveLiquor(value: Partial<LiquorRecord> & Pick<LiquorRecord, "name" | "kind" | "salePrice" | "costPrice">, user: User) {
  await requireUser(user);
  const id = value.id || entityId("liquor");
  const timestamp = now();
  const [existingSnapshot, allSnapshot] = await Promise.all([get(rootRef(`liquorCosts/${id}`)), get(rootRef("liquorCosts"))]);
  const before = existingSnapshot.val() as LiquorRecord | null;
  if (value.id && !before) throw new Error("対象の酒代原価データが見つかりません。最新データを読み込んでください。");
  assertFresh(before, value.updatedAt);
  const name = value.name.trim();
  if (!name) throw new Error("ボトル名を入力してください。");
  if (!nonNegative(value.salePrice) || !nonNegative(value.costPrice)) throw new Error("販売金額と酒代原価が正しくありません。");
  if (asArray<LiquorRecord>(allSnapshot.val()).some((row) => row.id !== id && row.kind === value.kind && String(row.name || "").trim() === name && Number(row.salePrice) === value.salePrice)) {
    throw new Error("同じ区分・ボトル名・販売金額の酒代原価がすでに登録されています。");
  }
  const oldClaim = before ? claimKey(before.kind, before.name, before.salePrice) : "";
  const newClaim = claimKey(value.kind, name, value.salePrice);
  let newClaimHandle: ClaimHandle | undefined;
  try {
    newClaimHandle = await acquireClaim("liquorClaims", newClaim, id);
  } catch (error) {
    throw claimAcquisitionError(error, "同じ区分・ボトル名・販売金額の酒代原価がすでに登録されています。");
  }
  try {
    await runReadyTransaction(rootRef(`liquorCosts/${id}`), (current) => {
      const existing = current as LiquorRecord | null;
      if (value.id && !existing) throw new Error("対象の酒代原価データが見つかりません。最新データを読み込んでください。");
      assertFresh(existing, value.updatedAt);
      return clean({ ...existing, ...withoutId(value), name, createdAt: existing?.createdAt || timestamp, updatedAt: timestamp });
    }, { applyLocally: false });
  } catch (error) {
    if (newClaimHandle) await releasePendingClaim(newClaimHandle).catch(() => undefined);
    throw error;
  }
  if (newClaimHandle) await commitClaimAfterEntitySaved(newClaimHandle, "酒代原価");
  if (oldClaim && oldClaim !== newClaim) await releaseClaimAfterEntitySaved("liquorClaims", oldClaim, id, "酒代原価");
  return id;
}
export async function deleteLiquor(id: string, expectedUpdatedAt: string, user: User) {
  await requireUser(user);
  const existing = (await get(rootRef(`liquorCosts/${id}`))).val() as LiquorRecord | null;
  if (!existing) return;
  assertFresh(existing, expectedUpdatedAt);
  await runReadyTransaction(rootRef(`liquorCosts/${id}`), (current) => {
    const row = current as LiquorRecord | null;
    if (!row) return null;
    assertFresh(row, expectedUpdatedAt);
    return null;
  }, { applyLocally: false });
  await releaseClaimAfterEntitySaved("liquorClaims", claimKey(existing.kind, existing.name, existing.salePrice), id, "酒代原価削除");
}

export async function saveCashFloat(amount: number, user: User, expectedAmount: number) {
  await requireUser(user, ["accounting", "op"]);
  if (!nonNegative(amount) || !nonNegative(expectedAmount)) throw new Error("つり銭設定額を確認してください。");
  await runReadyTransaction(rootRef("config/cashFloat"), (current) => {
    // 未設定の初期値は読込時と同じ20万円。0円の設定は有効。
    if ((current ?? 200000) !== expectedAmount) {
      throw new Error("別の端末でつり銭設定額が変更されています。入力額を控え、「最新データを読込」で確認してください。");
    }
    return amount;
  }, { applyLocally: false });
}

async function assertNoCancelledCastWork(closing: DailyClosing, message: string) {
  const activeIds = new Set(Object.values(closing.casts || {}).flatMap((row) =>
    row?.kind === "regular" && row.masterId ? [row.masterId] : []));
  const masters = await Promise.all([...activeIds].map((id) => get(rootRef(`casts/${id}`))));
  if (masters.some((snapshot) => snapshot.val()?.entryCancelledAt)) throw new Error(message);
}

async function assertTrialCastMasters(value: DailyClosing, before: DailyClosing | null) {
  const saved = Object.values(before?.casts || {});
  await Promise.all(value.casts.filter((row) => row.kind === "trial").map(async (row) => {
    // 過去日を再送するとき、登録当時の本人行はマスタの退店・削除後もそのまま使える。
    const previous = saved.find((item) => item?.kind === "trial" && item.masterId === row.masterId && item.name === row.name);
    if (previous && (row.trialRateCorrected || previous.hourlyRate === row.hourlyRate && !previous.trialRateCorrected)) return;
    const master = (await get(rootRef(`casts/${row.masterId}`))).val() as CastRecord | null;
    if (!master || master.status !== "trial" || master.deletedAt || master.name !== row.name
      || !hasTrialDay(master, value.businessDate)) {
      throw new Error(`${row.name}の体入登録が営業日と一致しません。体入キャストの照合をやり直してください。`);
    }
    if (!row.trialRateCorrected && row.hourlyRate !== trialRateOnDate(master, value.businessDate)) {
      throw new Error(`${row.name}の体入時給が登録内容と異なります。再照合するか店舗データで体入時給を訂正してください。`);
    }
  }));
}

async function assertEmployeePaymentMasters(value: DailyClosing, before: DailyClosing | null) {
  const payments = normalizeDailyEmployeePayments(value.employeePayments ?? value.employeePaymentsJson);
  const recorded = normalizeDailyEmployeePayments(before?.employeePaymentsJson ?? before?.employeePayments);
  const ids = [...new Set([...value.staffWork.map((row) => row.staffId), ...payments.map((row) => row.staffId)])];
  const snapshots = await Promise.all(ids.map((id) => get(rootRef(`staff/${id}`))));
  const masters = new Map(ids.map((id, index) => [id, snapshots[index].val() as StaffRecord | null]));
  const savedWork = Object.values(before?.staffWork || {});
  for (const work of value.staffWork) {
    const master = masters.get(work.staffId);
    if (master?.employmentType === "employee") throw new Error(`${work.name}は社員です。社員日払い欄から入力してください。`);
    if (work.kind !== "trial") continue;
    const previous = savedWork.find((row) => row?.kind === "trial" && row.staffId === work.staffId && row.name === work.name);
    if (!Number.isSafeInteger(work.hourlyRate) && previous?.hourlyRate !== work.hourlyRate) {
      throw new Error(`${work.name}の体入時給を1円単位で入力してください。`);
    }
    if (!previous && (!master || master.status !== "trial" || master.deletedAt || master.name !== work.name
      || !hasTrialDay(master, value.businessDate))) {
      throw new Error(`${work.name}の体入登録が営業日と一致しません。体入スタッフを選び直してください。`);
    }
  }
  for (const payment of payments) {
    const master = masters.get(payment.staffId);
    const historical = recorded.some((row) => row.staffId === payment.staffId && row.name === payment.name);
    if (master && master.employmentType !== "employee") throw new Error(`${payment.name}は社員として登録されていません。`);
    if (historical) continue;
    if (!master || master.deletedAt || !["active", "departed"].includes(master.status)) {
      throw new Error(`${payment.name}の社員登録が確認できません。社員を選び直してください。`);
    }
    if (master.name !== payment.name || !validDate(master.hiredAt) || master.hiredAt! > value.businessDate
      || master.status === "departed" && (!validDate(master.departedAt) || master.departedAt! < value.businessDate)) {
      throw new Error(`${payment.name}の名前・入社日・退職日が営業日と一致しません。社員を選び直してください。`);
    }
  }
}

export async function submitClosing(value: DailyClosing, user: User, expectedUpdatedAt?: string, shopOperatorUid?: string) {
  await requireUser(user, ["shop", "op"]);
  if (!value.posSnapshot) throw new Error("POS原本がありません。POS JSONを取り込み直してください。");
  await parsePosClosingV3(value.posSnapshot);
  if (!validDate(value.businessDate)) throw new Error("営業日が正しくありません。");
  await assertMonthOpen(value.businessDate.slice(0, 7));
  const cashLock = await acquireCashManagementLock(value.id, "submit", user);
  try {
    const [existingSnapshot, allSnapshot, monthStatesSnapshot] = await Promise.all([
      get(rootRef(`history/${value.id}`)), get(rootRef("history")), get(rootRef("accountingMonthStates")),
    ]);
    const before = existingSnapshot.val() as DailyClosing | null;
    const timestamp = nextEventTimestamp(now(), before?.updatedAt);
    const canonicalId = `daily_${value.businessDate.replaceAll("-", "")}`;
    if (!before && expectedUpdatedAt) {
      throw new Error(`${value.businessDate}の再編集元データは削除されたか、確認できなくなっています。新規データとして再作成せず、最新データを読み込んで確認してください。`);
    }
    if (!before && value.id !== canonicalId) {
      throw new Error(`新規の日次データIDが営業日と一致しません。${value.businessDate}のJSONを読み込み直してください。`);
    }
    if (before && !expectedUpdatedAt) throw new Error(existingClosingSubmissionMessage(before));
    assertFresh(before, expectedUpdatedAt);
    if (before && before.businessDate !== value.businessDate) throw new Error("再送時に営業日は変更できません。元の営業日データから再編集してください。");
    if (shopOperatorUid && before && before.status !== "returned") throw new Error("差戻し中の営業日だけ再編集できます。");
    if (before && !["returned", "withdrawn"].includes(before.status)) throw new Error("差戻しまたは取下げ済みのデータだけ再送できます。");
    if (["castInputRevision", "castReturnHandoffId", "castReturnProductAllocation"].some((key) => key in value)) {
      throw new Error("現在は使用できない編集情報が含まれています。店舗の送信済みデータから再編集してください。");
    }
    validateDailyClosingForSubmission(value, before);
    await Promise.all([
      assertEmployeePaymentMasters(value, before),
      assertTrialCastMasters(value, before),
      assertNoCancelledCastWork(value, "入店取消済みの在籍キャストが含まれています。キャストの照合を修正してから送信してください。"),
    ]);
    const monthStates = Object.entries((monthStatesSnapshot.val() || {}) as Record<string, AccountingMonthState>)
      .map(([month, state]) => ({ ...state, month }));
    assertCashLedgerChange(before ? { ...before, id: value.id } : null, value, asArray<DailyClosing>(allSnapshot.val()), monthStates);
    const suppliedReason = value.cashRevisionReason?.trim() || "";
    if (suppliedReason.length > 500) throw new Error("現金改訂理由は500文字以内で入力してください。");
    if (before && !sameCashReconciliation(before.cash, value.cash) && !suppliedReason) {
      throw new Error("保存済みの現金記録を変更する理由を入力してください。");
    }
    const revisionReason = suppliedReason || "店舗データ再送";
    const sameBusinessDate = asArray<DailyClosing>(allSnapshot.val()).find((row) => row.id !== value.id && row.businessDate === value.businessDate);
    if (sameBusinessDate) {
      throw new Error(existingClosingSubmissionMessage(sameBusinessDate));
    }
    const duplicate = asArray<DailyClosing>(allSnapshot.val()).find((row) => row.id !== value.id && row.submissionId === value.submissionId && row.checksum === value.checksum);
    if (duplicate) throw new Error(`${duplicate.businessDate}に同じPOS JSONが送信済みです。`);
    const oldClaim = before ? posSubmissionClaimKey(before.checksum) : "";
    const oldLegacyClaim = before ? claimKey(before.submissionId, before.checksum) : "";
    const newClaim = posSubmissionClaimKey(value.checksum);
    let newClaimHandle: ClaimHandle | undefined;
    try {
      newClaimHandle = await acquireClaim("posSubmissionClaims", newClaim, value.id);
    } catch (error) {
      throw claimAcquisitionError(error, "同じPOS JSONがすでに送信されています。最新データを読み込んで確認してください。");
    }
    try {
      await assertCashManagementLockOwned(cashLock);
      const operationId = before ? secureRandomUUID() : undefined;
      const stored = clean({
          ...withoutId(value),
          // 日次の社員明細はスカラーで保存し、状態変更時の部分削除もサーバールールで防ぐ。
          employeePayments: undefined,
          employeePaymentsJson: (() => {
            const rows = normalizeDailyEmployeePayments(value.employeePayments ?? value.employeePaymentsJson);
            return rows.length ? JSON.stringify(rows) : undefined;
          })(),
          cashManagementToken: cashLock.token,
          cashRevisionId: operationId,
          previousUpdatedAt: before?.updatedAt,
          cashRevisionReason: before ? revisionReason : undefined,
          legacyCashConfirmed: undefined,
          businessMonth: value.businessDate.slice(0, 7),
          status: "submitted",
          approvedAt: undefined,
          approvedBy: undefined,
          withdrawnAt: undefined,
          returnedAt: undefined,
          returnedBy: undefined,
          returnedFromStatus: undefined,
          returnReason: undefined,
          submittedAt: timestamp,
          submittedAtMs: serverOrderTimestamp(),
          submittedBy: user.uid,
          shopOperatorUid,
          updatedAt: timestamp,
      });
      if (before && operationId) {
        const revision: CashRevision = {
          schema: 1, dailyId: value.id, businessDate: value.businessDate, operationId,
          cashManagementToken: cashLock.token, beforeCash: before.cash,
          beforeRecordJson: oldRecordForCashRevision(before), beforeUpdatedAt: before.updatedAt,
          beforeStatus: before.status, actor: user.uid, shopOperatorUid, createdAtMs: serverOrderTimestamp(), reason: revisionReason,
        };
        await applyCashRevisionAtomically(value.id, stored, revision);
      } else {
        await runReadyTransaction(rootRef(`history/${value.id}`), (current) => {
          if (current) throw new Error("同じ営業日が別の端末で保存されました。最新データを読み込んでください。");
          return stored;
        }, { applyLocally: false });
      }
    } catch (error) {
      if (!(error instanceof AmbiguousCashRevisionWriteError) && newClaimHandle) await releasePendingClaim(newClaimHandle).catch(() => undefined);
      throw error;
    }
    if (newClaimHandle) await commitClaimAfterEntitySaved(newClaimHandle, "店舗送信データ");
    if (oldClaim && oldClaim !== newClaim) await releaseClaimAfterEntitySaved("posSubmissionClaims", oldClaim, value.id, "店舗送信データ");
    if (oldLegacyClaim && oldLegacyClaim !== newClaim && oldLegacyClaim !== oldClaim) {
      await releaseClaimAfterEntitySaved("posSubmissionClaims", oldLegacyClaim, value.id, "店舗送信データ");
    }
  } finally {
    await releaseCashManagementLock(cashLock).catch(() => undefined);
  }
}
export async function withdrawClosing(id: string, expected: ClosingRevision, user: User) {
  await requireUser(user, ["shop", "op"]);
  await assertMonthOpen(expected.businessDate.slice(0, 7));
  const timestamp = now();
  await runReadyTransaction(rootRef(`history/${id}`), (current) => {
    const existing = current as DailyClosing | null;
    if (!existing || !["submitted", "returned"].includes(existing.status)) throw new Error("このデータは取り下げできません。");
    assertClosingRevision(existing, expected);
    return clean({
      ...existing,
      businessMonth: existing.businessDate.slice(0, 7),
      status: "withdrawn",
      approvedAt: undefined,
      approvedBy: undefined,
      withdrawnAt: timestamp,
      updatedAt: timestamp,
    });
  }, { applyLocally: false });
}

export async function deleteUnapprovedClosing(id: string, expected: ClosingRevision, user: User) {
  await requireUser(user, ["shop", "op"]);
  if (!id || /[.#$\/\[\]]/.test(id)) throw new Error("削除対象の店舗データIDが正しくありません。");
  if (!validDate(expected.businessDate)) throw new Error("営業日が正しくありません。");
  const month = expected.businessDate.slice(0, 7);
  await assertMonthOpen(month);
  // 取得順は必ず現金ロック → 個別削除ロック。逆順では待たない。
  const cashLock = await acquireCashManagementLock(id, "delete", user);
  try {
    const currentSnapshot = await get(rootRef(`history/${id}`));
    const current = currentSnapshot.val() as DailyClosing | null;
    if (!current) throw new Error("この送信済みデータはすでに削除されています。最新データを読み込んでください。");
    assertClosingRevision(current, expected);
    if (!isUnapprovedClosingStatus(current.status)) {
      throw new Error("承認済みデータは完全削除できません。経理またはOPが差し戻してから削除してください。");
    }
    const [allSnapshot, monthStatesSnapshot] = await Promise.all([get(rootRef("history")), get(rootRef("accountingMonthStates"))]);
    const monthStates = Object.entries((monthStatesSnapshot.val() || {}) as Record<string, AccountingMonthState>)
      .map(([month, state]) => ({ ...state, month }));
    assertCashLedgerChange({ ...current, id }, null, asArray<DailyClosing>(allSnapshot.val()), monthStates);
    const currentClaimKeys = [...new Set([
      posSubmissionClaimKey(current.checksum),
      claimKey(current.submissionId, current.checksum),
    ])];
    const currentClaimOwners = await Promise.all(currentClaimKeys.map(async (key) =>
      claimId((await get(rootRef(`posSubmissionClaims/${key}`))).val())));
    if (currentClaimOwners.some((owner) => owner && owner !== id)) {
      throw new Error("POS重複防止情報が別の営業日データを参照しています。削除せず管理者へ連絡してください。");
    }

    let deletionLock: DailyClosingDeletionLock;
    try {
      deletionLock = await acquireDailyClosingDeletionLock(id, expected, user, cashLock);
    } catch (error) {
      const detail = `${String((error as { code?: unknown } | null)?.code || "")} ${error instanceof Error ? error.message : String(error || "")}`;
      if (/permission.?denied/i.test(detail)) {
        throw new Error("削除対象の状態または月次状態が別の端末で更新されました。最新データを読み込んでからやり直してください。");
      }
      throw error;
    }

    let deleted = false;
    try {
      await assertCashManagementLockOwned(cashLock);
      await applyDailyClosingDeletionPlan(deletionLock);
      deleted = true;
    } finally {
      if (!deleted) await releaseDailyClosingDeletionLock(deletionLock).catch(() => undefined);
    }
  } finally {
    await releaseCashManagementLock(cashLock).catch(() => undefined);
  }
}

export async function approveClosing(id: string, expected: ClosingRevision, user: User) {
  await requireUser(user, ["accounting", "op"]);
  await assertMonthOpen(expected.businessDate.slice(0, 7));
  const cashLock = await acquireCashManagementLock(id, "approve", user);
  try {
    const all = asArray<DailyClosing>((await get(rootRef("history"))).val());
    const selected = all.find((row) => row.id === id);
    if (!selected || selected.status !== "submitted") throw new Error("経理確認待ちのデータだけ承認できます。");
    assertClosingRevision(selected, expected);
    await assertNoCancelledCastWork(selected, "入店取消済みの在籍キャストが含まれています。店舗へ差し戻し、キャストの照合を修正してください。");
    const cashIssues = [...cashDayIssues(selected, all),
      ...cashLedgerIssues(all.filter((row) => row.businessDate <= selected.businessDate), selected.businessDate.slice(0, 7))];
    if (cashIssues.length) throw new Error(`現金記録を確認できないため承認できません。${[...new Set(cashIssues)].join("\n")}`);
    const timestamp = nextEventTimestamp(now(), selected.updatedAt);
    await assertCashManagementLockOwned(cashLock);
    await runReadyTransaction(rootRef(`history/${id}`), (current) => {
      const existing = current as DailyClosing | null;
      if (!existing || existing.status !== "submitted") throw new Error("経理確認待ちのデータだけ承認できます。");
      assertClosingRevision(existing, expected);
      const issues = normalizeDailyClosing(existing).integrityIssues || [];
      if (issues.length) throw new Error(`データ不備が${issues.length}件あるため承認できません。詳細を確認し、店舗へ差し戻してください。`);
      return clean({
        ...existing,
        cashManagementToken: cashLock.token,
        businessMonth: existing.businessDate.slice(0, 7),
        status: "approved",
        approvedAt: timestamp,
        approvedBy: user.uid,
        returnReason: undefined,
        updatedAt: timestamp,
      });
    }, { applyLocally: false });
  } finally {
    await releaseCashManagementLock(cashLock).catch(() => undefined);
  }
}
export async function returnClosing(id: string, expected: ClosingRevision, reason: string, user: User) {
  await requireUser(user, ["accounting", "op"]);
  await assertMonthOpen(expected.businessDate.slice(0, 7));
  const normalizedReason = reason.trim();
  if (!normalizedReason) throw new Error("差戻し理由を入力してください。");
  if (normalizedReason.length > 500) throw new Error("差戻し理由は500文字以内で入力してください。");
  const returnedAt = now();
  await runReadyTransaction(rootRef(`history/${id}`), (current) => {
    const existing = current as DailyClosing | null;
    if (!existing || !["submitted", "approved"].includes(existing.status)) throw new Error("経理確認待ちまたは承認済みのデータだけ差し戻せます。");
    assertClosingRevision(existing, expected);
    return clean({
      ...existing,
      businessMonth: existing.businessDate.slice(0, 7),
      status: "returned",
      returnedAt,
      returnedBy: user.uid,
      returnedFromStatus: existing.status,
      returnReason: normalizedReason,
      updatedAt: returnedAt,
    });
  }, { applyLocally: false });
}

export async function saveMonthlyAdjustments(value: MonthlyAdjustments, user: User) {
  await requireUser(user, ["accounting", "op"]);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value.month)) throw new Error("対象月を正しく選択してください。");
  await assertMonthOpen(value.month);
  const numberMaps = [value.withholdingByCast, value.staffSalesAllowance, value.staffBottleAllowance, value.driverRemoteAllowance];
  if (numberMaps.some((map) => Object.values(map).some((amount) => !nonNegative(amount)))) throw new Error("経理入力には0以上の金額を入力してください。");
  if (Object.entries(value.legacyBottleClassifications || {}).some(([key, classification]) => !key || !["honShimei", "jonaiExtension", "excluded"].includes(classification))) {
    throw new Error("旧日次データのボトル区分が正しくありません。");
  }
  if (!nonNegative(value.cardFee) || (value.liquorDeliveryAmount !== undefined && !nonNegative(value.liquorDeliveryAmount))) throw new Error("経費金額が正しくありません。");
  if (value.fixedExpenses.some((row) => !row.account.trim() || !nonNegative(row.amount))) throw new Error("固定経費の科目と金額を確認してください。");
  if ((value as MonthlyAdjustments & { consumptionTaxRateInput?: unknown }).consumptionTaxRateInput !== undefined) throw new Error("預かり消費税率の入力を完了してから保存してください。");
  const consumptionTaxRate = validateConsumptionTaxRate(value.consumptionTaxRate);
  const expenseInputs = validateAccountingExpenseInputs(value.expenseInputs ?? [], value.month);
  if (expenseInputs.some((row) => row.businessDate)) {
    const historySnapshot = await get(rootRef("history"));
    validateAccountingExpenseInputs(expenseInputs, value.month, asArray<DailyClosing>(historySnapshot.val()).map(normalizeDailyClosing));
  }
  const timestamp = now();
  await runReadyTransaction(rootRef(`accountingAdjustments/${value.month}`), (current) => {
    const existing = current as Omit<MonthlyAdjustments, "month"> | null;
    const currentRevision = Number(existing?.revision || 0);
    const expectedRevision = Number(value.revision || 0);
    if (currentRevision !== expectedRevision) throw new Error("別の端末で月次入力が更新されています。入力内容を控え、最新データを読み込んでから反映し直してください。");
    if (castInputSignature(value.castInputs) !== castInputSignature(existing?.castInputs)) {
      throw new Error("キャストの追加入力は専用画面から保存してください。月次入力とあわせて最新データを読み込んでください。");
    }
    if (JSON.stringify(canonicalComparisonValue(value.driverRemoteAllowance || {})) !== JSON.stringify(canonicalComparisonValue(existing?.driverRemoteAllowance || {}))) {
      throw new Error("遠方手当は店舗作業の「送迎」から登録してください。以前の月額は保持されます。");
    }
    const { month: _month, ...stored } = value;
    return clean({ ...stored, consumptionTaxRate, expenseInputs: expenseInputs.length ? Object.fromEntries(expenseInputs.map((row) => [row.id, row])) : undefined,
      castInputs: existing?.castInputs, revision: currentRevision + 1,
      updatedAt: nextEventTimestamp(timestamp, existing?.updatedAt), updatedBy: user.uid });
  }, { applyLocally: false });
}

function castInputSignature(value: unknown) {
  return JSON.stringify(canonicalComparisonValue(normalizeCastAccountingInputs(value)
    .sort((left, right) => left.id.localeCompare(right.id))));
}

function castInputUserFields(row: CastAccountingInput) {
  return { id: row.id, castId: row.castId, castName: row.castName, kind: row.kind,
    label: row.label, amount: row.amount, ...(row.businessDate ? { businessDate: row.businessDate } : {}) };
}

/** 店舗原本・現金記録を変えず、月次の追加額だけを共通revisionで保存する。 */
export async function saveCastAccountingInputs(month: string, inputs: CastAccountingInput[], expectedRevision: number, user: User) {
  await requireUser(user, ["accounting", "op"]);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("対象月を正しく選択してください。");
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error("月次入力の版番号が正しくありません。最新データを読み込んでください。");
  if (!Array.isArray(inputs)) throw new Error("キャストの追加入力を確認できません。");
  const requested = normalizeCastAccountingInputs(inputs);
  castAccountingInputTotals(requested);
  if (requested.some((row) => row.businessDate && (!validDate(row.businessDate) || !row.businessDate.startsWith(month + "-")))) {
    throw new Error("入力日は対象月の正しい日付を選択してください。");
  }
  await assertMonthOpen(month);
  const [castSnapshot, historySnapshot] = await Promise.all([get(rootRef("casts")), get(rootRef("history"))]);
  const casts = asArray<CastRecord>(castSnapshot.val());
  const closings = asArray<DailyClosing>(historySnapshot.val()).map(normalizeDailyClosing);
  const timestamp = now();
  const result = await runReadyTransaction(rootRef(`accountingAdjustments/${month}`), (current) => {
    const existing = current as Omit<MonthlyAdjustments, "month"> | null;
    const revision = Number(existing?.revision || 0);
    if (revision !== expectedRevision) throw new Error("別の端末で月次入力が更新されています。入力内容を控え、最新データを読み込んでから反映し直してください。");
    const previousInputs = normalizeCastAccountingInputs(existing?.castInputs);
    if (castInputSignature(requested.filter((row) => row.kind === "transport")) !== castInputSignature(previousInputs.filter((row) => row.kind === "transport"))) {
      throw new Error("送迎代は店舗作業の「送迎」から登録・変更・削除してください。");
    }
    const previous = new Map(previousInputs.map((row) => [row.id, row]));
    const prepared = requested.map((row) => {
      const before = previous.get(row.id);
      if (before && JSON.stringify(castInputUserFields(before)) === JSON.stringify(castInputUserFields(row))) return before;
      const member = casts.find((cast) => cast.id === row.castId && cast.status === "active" && !cast.deletedAt);
      if (!member || member.name !== row.castName) throw new Error(`${row.castName}の在籍情報が現在の登録と一致しません。最新データを読み込んでください。`);
      const sources = castAccountingAttendanceSources(closings, casts, month, row.castId)
        .filter((source) => !row.businessDate || source.businessDate === row.businessDate);
      const source = sources.at(-1);
      if (!source) throw new Error(`${row.castName}の${row.businessDate || month}に承認済みの出勤がありません。先に店舗データを承認してください。`);
      return { ...castInputUserFields(row), attendanceClosingId: source.closingId, attendanceIndex: source.castIndex };
    });
    const initial = existing || { withholdingByCast: {}, staffSalesAllowance: {}, staffBottleAllowance: {},
      driverRemoteAllowance: {}, fixedExpenses: [], cardFee: 0 };
    return clean({ ...initial, castInputs: prepared.length ? Object.fromEntries(prepared.map((row) => [row.id, row])) : undefined,
      revision: revision + 1, updatedAt: nextEventTimestamp(timestamp, existing?.updatedAt), updatedBy: user.uid });
  }, { applyLocally: false });
  if (!result.committed) throw new Error("キャストの追加入力を保存できませんでした。最新データを確認してください。");
}

const transportIdentifier = (value: string) => /^[A-Za-z0-9_-]+$/.test(value);
const transportAmount = (value: number) => [500, 1000, 1500, 2000].includes(value);
function assertTransportRequest(month: string, expectedRevision: number, id?: string, businessDate?: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("対象月を正しく選択してください。");
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error("送迎情報の版番号が正しくありません。");
  if (id !== undefined && !transportIdentifier(id)) throw new Error("送迎の対象者が正しくありません。");
  if (businessDate !== undefined && (!validDate(businessDate) || !businessDate.startsWith(month + "-"))) throw new Error("対象月の正しい日付を選択してください。");
}
async function currentTransportSources(month: string): Promise<DomainWorkspaceData> {
  const [casts, drivers, history, inputs, settings, transportMonth] = await Promise.all([
    get(rootRef("casts")), get(rootRef("drivers")), readWorkAllowanceClosings(month),
    get(query(rootRef(`accountingAdjustments/${month}/castInputs`), orderByChild("kind"), equalTo("transport"))),
    get(rootRef("config/transportSettings")), get(rootRef(`transportMonths/${month}`)),
  ]);
  return { ...emptyData, casts: asArray<CastRecord>(casts.val()), drivers: asArray<DriverRecord>(drivers.val()),
    closings: history,
    transportSettings: normalizeTransportSettings(settings.val()),
    transportMonths: { [month]: normalizeTransportMonth(transportMonth.val()) },
    transportLegacyInputs: { [month]: normalizeCastAccountingInputs(inputs.val()) } };
}
/** 設定だけを更新し、過去の記録・金額には触れない。 */
export async function saveTransportSettings(value: TransportSettings, month: string, user: User) {
  await requireUser(user, ["shop", "op"]);
  assertTransportRequest(month, value.revision);
  const requested = normalizeTransportSettings(value);
  await assertMonthOpen(month);
  const data = await currentTransportSources(month);
  const timestamp = now();
  const result = await runReadyTransaction(rootRef("config/transportSettings"), (raw) => {
    const current = normalizeTransportSettings(raw);
    if (current.revision !== requested.revision) throw new Error("別の端末で送迎設定が更新されています。最新データを読み込んでください。");
    for (const id of Object.keys(current.castRegistrations)) {
      if (!requested.castRegistrations[id] && (transportCastDays(data, month, id).some((day) => day.hasRecord && day.amount > 0) || transportUnresolvedLegacyInputs(data, month, id).length > 0)) {
        throw new Error("当月に送迎記録があるため削除できません");
      }
    }
    for (const id of Object.keys(requested.castRegistrations)) {
      if (!current.castRegistrations[id] && !data.casts.some((cast) => cast.id === id && cast.status === "active" && !cast.deletedAt)) {
        throw new Error("在籍キャストのみ送迎登録できます。最新データを読み込んでください。");
      }
    }
    return clean({ ...requested, revision: current.revision + 1, updatedAt: nextEventTimestamp(timestamp, current.updatedAt), updatedBy: user.uid });
  }, { applyLocally: false });
  if (!result.committed) throw new Error("送迎設定を保存できませんでした。");
}
async function saveTransportDayUpdate(month: string, kind: "casts" | "drivers", personId: string, businessDate: string,
  day: unknown, expectedRevision: number, previous: TransportMonth | undefined, settings: TransportSettings | undefined, user: User) {
  if ((previous?.revision || 0) !== expectedRevision) throw new Error("別の端末で送迎記録が更新されています。最新データを読み込んでください。");
  // 親validateのrevision検証と、日別writeのnewData.existsによる削除禁止を同時に適用する。
  try {
    await update(rootRef(), clean({
      [`transportMonths/${month}/${kind}/${personId}/${businessDate}`]: day,
      [`transportMonths/${month}/revision`]: expectedRevision + 1,
      [`transportMonths/${month}/updatedAt`]: nextEventTimestamp(now(), previous?.updatedAt),
      [`transportMonths/${month}/updatedBy`]: user.uid,
      "config/transportSettings/revision": (settings?.revision || 0) + 1,
      "config/transportSettings/updatedAt": nextEventTimestamp(now(), settings?.updatedAt),
      "config/transportSettings/updatedBy": user.uid,
    }));
  } catch (error) {
    const latest = normalizeTransportMonth((await get(rootRef(`transportMonths/${month}`))).val());
    if (latest.revision !== expectedRevision) throw new Error("送迎記録が更新されています。最新データを読み込み、保存結果を確認してください。");
    throw error;
  }
}
export async function saveCastTransportDay(month: string, castId: string, businessDate: string, amount: number, expectedRevision: number, user: User) {
  await requireUser(user, ["shop", "op"]);
  assertTransportRequest(month, expectedRevision, castId, businessDate);
  if (amount !== 0 && !isCastTransportAmount(amount)) throw new Error("送迎代は500円単位の登録済み金額を選択してください。");
  await assertMonthOpen(month);
  const data = await currentTransportSources(month);
  const previous = data.transportMonths?.[month]?.casts[castId]?.[businessDate];
  const legacyDay = transportCastDays(data, month, castId).find((day) => day.businessDate === businessDate);
  const source = transportAttendance(data, month, castId, "cast").find((day) => day.businessDate === businessDate);
  const hasExisting = Boolean(previous || legacyDay?.hasRecord);
  const registration = data.transportSettings?.castRegistrations[castId];
  if (amount > 0) {
    const cast = data.casts.find((row) => row.id === castId && !row.deletedAt);
    const departedRepair = cast?.status === "departed" && previous?.amount === amount;
    if (!cast || (cast.status !== "active" && !departedRepair)) throw new Error("在籍キャストのみ送迎を記録できます。退店者は保存済み記録の同額で出勤根拠だけ修復できます。");
    if (!source) throw new Error("店舗から送信済みの本人の出勤日を選択してください。");
    if (!registration && !hasExisting) throw new Error("先にキャスト送迎登録を行ってください。");
    if (registration && previous?.amount !== amount && !registration.amounts.includes(amount)) throw new Error("登録済みの送迎金額を選択してください。最新データを読み込んでください。");
  } else if (!hasExisting) throw new Error("削除対象の送迎記録がありません。");
  const fallbackClosing = data.closings.find((closing) => closing.businessDate === businessDate && closing.casts.some((cast) => cast.masterId === castId));
  const legacyInput = data.transportLegacyInputs?.[month]?.find((input) => legacyDay?.legacyInputIds.includes(input.id));
  const attendanceClosingId = source?.closingId || previous?.attendanceClosingId || legacyInput?.attendanceClosingId || fallbackClosing?.id || "legacy_removed";
  const attendanceIndex = source?.index ?? previous?.attendanceIndex ?? legacyInput?.attendanceIndex ?? Math.max(0, fallbackClosing?.casts.findIndex((cast) => cast.masterId === castId) ?? 0);
  const day = { amount, legacyInputIds: [...new Set([...(previous?.legacyInputIds || []), ...(legacyDay?.legacyInputIds || [])])], attendanceClosingId, attendanceIndex };
  await saveTransportDayUpdate(month, "casts", castId, businessDate, day, expectedRevision, data.transportMonths?.[month], data.transportSettings, user);
}
export async function saveDriverTransportDay(month: string, driverId: string, businessDate: string, entries: Record<string, number>, expectedRevision: number, user: User) {
  await requireUser(user, ["shop", "op"]);
  assertTransportRequest(month, expectedRevision, driverId, businessDate);
  if (!entries || Array.isArray(entries) || Object.entries(entries).some(([id, amount]) => !transportIdentifier(id) || !transportAmount(amount))) throw new Error("遠方手当の金額を正しく選択してください。");
  await assertMonthOpen(month);
  const data = await currentTransportSources(month);
  const previous = data.transportMonths?.[month]?.drivers[driverId]?.[businessDate];
  const source = transportAttendance(data, month, driverId, "driver").find((day) => day.businessDate === businessDate);
  if (Object.keys(entries).length) {
    if (!data.drivers.some((driver) => driver.id === driverId)) throw new Error("登録されているドライバーを選択してください。");
    if (!source) throw new Error("店舗から送信済みの本人の出勤日を選択してください。");
    if (Object.entries(entries).some(([id, amount]) => previous?.entries[id] !== amount && !data.transportSettings?.remoteAmounts.includes(amount))) throw new Error("登録済みの遠方手当金額を選択してください。最新データを読み込んでください。");
  } else if (!previous) throw new Error("削除対象の遠方手当がありません。");
  const day = { entries, attendanceClosingId: source?.closingId || previous!.attendanceClosingId, attendanceIndex: source?.index ?? previous!.attendanceIndex };
  await saveTransportDayUpdate(month, "drivers", driverId, businessDate, day, expectedRevision, data.transportMonths?.[month], data.transportSettings, user);
}

/** 可・否を日別に保存する。否も残し、旧日次の手当が復活することを防ぐ。 */
export async function saveBeautyAllowanceDay(month: string, castId: string, businessDate: string, eligible: boolean, expectedRevision: number, user: User) {
  await requireUser(user, ["shop", "op"]);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("対象月を正しく選択してください。");
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error("美容室手当の版番号が正しくありません。");
  if (!/^[A-Za-z0-9_-]+$/.test(castId)) throw new Error("美容室手当の対象キャストが正しくありません。");
  if (!validDate(businessDate) || !businessDate.startsWith(month + "-")) throw new Error("対象月の正しい日付を選択してください。");
  if (typeof eligible !== "boolean") throw new Error("美容室手当の可否を選択してください。");
  await assertMonthOpen(month);
  const [casts, history, monthSnapshot] = await Promise.all([
    get(rootRef("casts")), readWorkAllowanceClosings(month), get(rootRef("beautyMonths/" + month)),
  ]);
  const previousMonth = normalizeBeautyMonth(monthSnapshot.val());
  if (previousMonth.revision !== expectedRevision) throw new Error("別の端末で美容室手当が更新されています。最新データを読み込んでください。");
  const data: DomainWorkspaceData = { ...emptyData, casts: asArray<CastRecord>(casts.val()),
    closings: history, beautyMonths: { [month]: previousMonth } };
  const previous = previousMonth.casts[castId]?.[businessDate];
  const sources = beautyAttendance(data, month, castId).filter((day) => day.businessDate === businessDate);
  if (sources.length > 1 && (eligible || !previous)) throw new Error("同日の本人の在籍出勤が重複しています。日次の出勤を確認してください。");
  const source = sources.length === 1 ? sources[0] : undefined;
  const legacyDay = beautyCastDays(data, month, castId).find((day) => day.businessDate === businessDate);
  if (eligible) {
    const cast = data.casts.find((row) => row.id === castId && !row.deletedAt);
    const departedRepair = cast?.status === "departed" && previous?.eligible === true;
    if (!cast || (cast.status !== "active" && !departedRepair)) throw new Error("在籍キャストのみ美容室手当を記録できます。退店者は保存済み記録の出勤根拠だけ修復できます。");
    if (!source) throw new Error("店舗から送信済みの本人の在籍区分の出勤日を選択してください。体入日は美容室手当の対象外です。");
  } else if (!source && !previous && !legacyDay?.hasRecord) {
    throw new Error("店舗から送信済みの本人の在籍区分の出勤日を選択してください。体入日は美容室手当の対象外です。");
  }
  const legacySources = data.closings.filter((closing) => closing.businessDate === businessDate)
    .flatMap((closing) => closing.casts.flatMap((row, index) => row.masterId === castId && row.kind === "regular" && row.beautyAllowance === 500
      ? [{ closingId: closing.id, index, posCastId: row.posCastId }] : []));
  if (!previous && !source && legacySources.length !== 1) throw new Error("旧美容室手当の本人の出勤を一意に確認できません。日次の出勤を確認してください。");
  const sourceRow = source && data.closings.find((closing) => closing.id === source.closingId)?.casts[source.index];
  const anchor = !eligible && previous ? previous : source ? {
    attendanceClosingId: source.closingId, attendanceIndex: source.index, attendancePosCastId: sourceRow?.posCastId || "",
  } : { attendanceClosingId: legacySources[0]?.closingId || "", attendanceIndex: legacySources[0]?.index ?? 0, attendancePosCastId: legacySources[0]?.posCastId || "" };
  if (!anchor.attendancePosCastId) throw new Error("美容室手当の本人のPOS出勤識別子を確認できません。日次の出勤を確認してください。");
  if (eligible && previous && (previous.attendanceClosingId !== anchor.attendanceClosingId || previous.attendancePosCastId !== anchor.attendancePosCastId)) {
    const oldClosing = data.closings.find((closing) => closing.id === previous.attendanceClosingId && closing.businessDate === businessDate);
    const unresolvedRemap = oldClosing?.casts.some((row) => {
      if (row.kind !== "regular" || row.posCastId !== previous.attendancePosCastId || row.masterId === castId || row.beautyAllowance <= 0) return false;
      const replacement = previousMonth.casts[row.masterId]?.[businessDate];
      return !replacement || replacement.attendanceClosingId !== previous.attendanceClosingId || replacement.attendancePosCastId !== previous.attendancePosCastId;
    });
    if (unresolvedRemap) throw new Error("元のPOS出勤に旧手当が残っています。日次のキャスト照合を確認し、照合先キャストの美容室手当が元のPOS出勤を参照しているか確認してください。");
  }
  const day = { eligible, attendanceClosingId: anchor.attendanceClosingId, attendanceIndex: anchor.attendanceIndex, attendancePosCastId: anchor.attendancePosCastId };
  try {
    await update(rootRef(), {
      ["beautyMonths/" + month + "/casts/" + castId + "/" + businessDate]: day,
      ["beautyMonths/" + month + "/revision"]: expectedRevision + 1,
      ["beautyMonths/" + month + "/updatedAt"]: nextEventTimestamp(now(), previousMonth.updatedAt),
      ["beautyMonths/" + month + "/updatedBy"]: user.uid,
    });
  } catch (error) {
    const latest = normalizeBeautyMonth((await get(rootRef("beautyMonths/" + month))).val());
    if (latest.revision !== expectedRevision) throw new Error("美容室手当が更新されています。最新データを読み込み、保存結果を確認してください。");
    if (/permission[_-]denied/i.test(error instanceof Error ? error.message : String(error))) {
      throw new Error("美容室手当を保存できません。日次の出勤・キャスト照合と月次確定状態を確認し、最新データを読み込んでください。入力は保持しています。");
    }
    throw error;
  }
}

async function currentMonthlySources(month: string) {
  const [casts, staff, introducers, closings, adjustment, entryEvents, introducerDeletionCommits, introducerMonthEvents, transportMonth, beautyMonth] = await Promise.all([
    get(rootRef("casts")),
    get(rootRef("staff")),
    get(rootRef("introducers")),
    get(rootRef("history")),
    get(rootRef(`accountingAdjustments/${month}`)),
    get(rootRef(`introducerEntryEvents/${month}`)),
    get(rootRef("introducerDeletionCommits")),
    get(rootRef(`introducerMonthEvents/${month}`)),
    get(rootRef(`transportMonths/${month}`)), get(rootRef(`beautyMonths/${month}`)),
  ]);
  const data: DomainWorkspaceData = {
    beautyMonths: { [month]: normalizeBeautyMonth(beautyMonth.val()) },
    transportMonths: { [month]: normalizeTransportMonth(transportMonth.val()) },
    casts: asArray<CastRecord>(casts.val()),
    staff: asArray<StaffRecord>(staff.val()),
    drivers: [],
    introducers: asArray<IntroducerRecord>(introducers.val()),
    liquor: [],
    closings: asArray<DailyClosing>(closings.val()).map(normalizeDailyClosing)
      .sort((left, right) => right.businessDate.localeCompare(left.businessDate)),
    adjustments: [],
    cashFloat: 0,
  };
  const adjustments = normalizeMonthlyAdjustments({
    month,
    withholdingByCast: {},
    staffSalesAllowance: {},
    staffBottleAllowance: {},
    driverRemoteAllowance: {},
    fixedExpenses: [],
    cardFee: 0,
    ...(adjustment.val() || {}),
  } as MonthlyAdjustments);
  const events = Object.entries((entryEvents.val() || {}) as Record<string, IntroducerEntryEvent>)
    .map(([id, row]) => ({ ...row, id, month }));
  // 以前の削除も、対象月へ引き継いだ月度紹介者に影響する。
  const rawDeletionCommits = Object.entries((introducerDeletionCommits.val() || {}) as Record<string, IntroducerDeletionCommit>)
    .filter(([, row]) => isCastMonth(row?.month) && row.month <= month);
  const deletionCommits = rawDeletionCommits.flatMap(([id, row]) => {
    const normalized = normalizeIntroducerDeletionCommit(row, id);
    return normalized ? [normalized] : [];
  });
  if (deletionCommits.length !== rawDeletionCommits.length) {
    throw new Error(`${month}の紹介者削除確定履歴が不正なため月次確定できません。Firebaseデータを確認してください。`);
  }
  const rawMonthEvents = Object.entries((introducerMonthEvents.val() || {}) as Record<string, IntroducerMonthEvent>);
  const monthEvents = rawMonthEvents.flatMap(([id, row]) => {
    const normalized = normalizeIntroducerMonthEvent(row, month, id);
    return normalized ? [normalized] : [];
  });
  if (monthEvents.length !== rawMonthEvents.length) {
    throw new Error(`${month}の紹介者削除・再設定履歴が不正なため月次確定できません。Firebaseデータを確認してください。`);
  }
  return { data, adjustments, events, deletionCommits, monthEvents };
}

function assertMonthlySourcesReady(
  month: string,
  sources: Awaited<ReturnType<typeof currentMonthlySources>>,
) {
  const check = canFinalizeMonthlyAccounting(
    sources.data,
    month,
    sources.adjustments,
    true,
    sources.events,
    sources.monthEvents,
    sources.deletionCommits,
  );
  if (check.allowed) return;
  if (check.unresolvedDaily.length > 0) {
    const labels: Record<DailyClosing["status"], string> = {
      submitted: "確認待ち",
      returned: "差戻し中",
      withdrawn: "店舗編集中（取下げ）",
      approved: "承認済み",
    };
    const details = check.unresolvedDaily
      .map((row) => `${row.businessDate}：${labels[row.status]}`)
      .join("、");
    throw new Error(`未承認・差戻し中・店舗編集中の日次データがあるため月次確定できません（${details}）。`);
  }
  if (check.unclassified.length > 0) {
    throw new Error("旧日次データのボトル区分に未指定があるため月次確定できません。");
  }
  throw new Error(check.integrityIssues[0] || "月次データに未解決の問題があるため確定できません。");
}

function canonicalComparisonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalComparisonValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, canonicalComparisonValue(child)]));
  }
  return value;
}

function comparableMonthlySnapshot(value: MonthlyAccountingSnapshot) {
  const { revision: _revision, createdAt: _createdAt, createdBy: _createdBy, ...content } = value;
  return JSON.stringify(canonicalComparisonValue(content));
}

function assertMonthlySnapshotMatchesCurrent(
  candidate: MonthlyAccountingSnapshot,
  expected: MonthlyAccountingSnapshot,
) {
  if (comparableMonthlySnapshot(candidate) !== comparableMonthlySnapshot(expected)) {
    throw new Error("月次計算結果が現在の元データと一致しません。最新データを読み込み、全項目を再確認してください。");
  }
}

async function assertMonthOpen(month: string) {
  const state = (await get(rootRef(`accountingMonthStates/${month}`))).val() as AccountingMonthState | null;
  if (state && state.status !== "open") throw new Error(`${month}は月次確定処理中または確定済みのため変更できません。先に月次確定を解除してください。`);
}

async function cleanupExpiredIntroducerDeletionLocks(serverNowMs: number) {
  const snapshot = await get(rootRef("introducerDeletionLocks"));
  const locks = (snapshot.val() || {}) as Record<string, IntroducerDeletionLock>;
  await Promise.all(Object.entries(locks)
    .filter(([, lock]) => Number(lock?.expiresAt || 0) <= serverNowMs)
    .map(([introducerId]) => runReadyTransaction(rootRef(`introducerDeletionLocks/${introducerId}`), (current) => {
      const lock = current as IntroducerDeletionLock | null;
      return lock && Number(lock.expiresAt || 0) <= serverNowMs ? null : current;
    }, { applyLocally: false })));
}

async function acquireAccountingFinalizeLock(month: string, operationId: string, user: User) {
  const serverClock = await firebaseServerNow();
  await cleanupExpiredIntroducerDeletionLocks(serverClock.milliseconds);
  const acquiredAt = serverClock.milliseconds;
  const expiresAt = acquiredAt + ACCOUNTING_FINALIZE_LOCK_TTL_MS;
  await runReadyTransaction(rootRef("accountingFinalizeLock"), (current) => {
    const lock = current as AccountingFinalizeLock | null;
    if (lock && Number(lock.expiresAt || 0) > serverClock.milliseconds && lock.operationId !== operationId) {
      throw new Error(`${lock.month || "別の月"}の月次確定処理中です。完了後にやり直してください。`);
    }
    return { operationId, owner: user.uid, month, acquiredAt, expiresAt };
  }, { applyLocally: false });
}

async function renewAccountingFinalizeLock(month: string, operationId: string, user: User) {
  const renewedAt = (await firebaseServerNow()).milliseconds;
  await runReadyTransaction(rootRef("accountingFinalizeLock"), (current) => {
    const lock = current as AccountingFinalizeLock | null;
    if (!lock || lock.operationId !== operationId || lock.owner !== user.uid || lock.month !== month) {
      throw new Error("月次確定用の排他情報が失われました。最新データを読み込んでください。");
    }
    return { ...lock, expiresAt: renewedAt + ACCOUNTING_FINALIZE_LOCK_TTL_MS };
  }, { applyLocally: false });
}

async function releaseAccountingFinalizeLock(operationId: string) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await runReadyTransaction(rootRef("accountingFinalizeLock"), (current) => {
        const lock = current as AccountingFinalizeLock | null;
        return lock?.operationId === operationId ? null : current;
      }, { applyLocally: false });
      return;
    } catch (error) {
      lastError = error;
      try {
        const current = (await get(rootRef("accountingFinalizeLock"))).val() as AccountingFinalizeLock | null;
        if (!current || current.operationId !== operationId) return;
      } catch {
        // 一時的な通信失敗はもう一度だけ同じoperationIdで安全に再試行する。
      }
    }
  }
  throw lastError;
}

export async function finalizeAccountingMonth(
  month: string,
  snapshot: MonthlyAccountingSnapshot,
  expectedStateRevision: number,
  user: User,
) {
  await requireUser(user, ["accounting", "op"]);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || snapshot.month !== month) throw new Error("対象月が正しくありません。");
  const storedRevisions = Object.keys((await get(rootRef(`accountingMonthSnapshots/${month}`))).val() || {})
    .map(Number)
    .filter((revision) => Number.isSafeInteger(revision) && revision > 0);
  const highestStoredRevision = storedRevisions.length ? Math.max(...storedRevisions) : 0;
  const operationId = secureRandomUUID();
  const startedAt = now();
  let snapshotRevision = 0;
  let lockAcquired = false;
  try {
    await acquireAccountingFinalizeLock(month, operationId, user);
    lockAcquired = true;
    const started = await runReadyTransaction(rootRef(`accountingMonthStates/${month}`), (current) => {
      const state = current as AccountingMonthState | null;
      const revision = Number(state?.revision || 0);
      if (revision !== expectedStateRevision) throw new Error("月次状態が別の端末で更新されています。最新データを読み込んでください。");
      if (state && state.status !== "open") throw new Error(state.status === "closed" ? "この月はすでに確定済みです。" : "別の端末で月次確定処理中です。");
      snapshotRevision = Math.max(Number(state?.currentSnapshotRevision || 0), highestStoredRevision) + 1;
      return clean({
        ...(state || {}), month, status: "closing", revision: revision + 1,
        operationId, updatedAt: startedAt, updatedBy: user.uid,
      });
    }, { applyLocally: false });
    if (!started.committed) throw new Error("月次確定を開始できませんでした。");

    const current = await currentMonthlySources(month);
    assertMonthlySourcesReady(month, current);
    const latestFingerprint = await monthlySourceFingerprint(current.data, month, current.adjustments, current.events, current.monthEvents, current.deletionCommits);
    if (latestFingerprint !== snapshot.sourceFingerprint) {
      throw new Error("月次データが更新されています。最新データを読み込み、全項目を再確認してください。");
    }
    const currentResults = calculateMonthlyAccounting(current.data, month, current.adjustments, current.events, current.monthEvents, current.deletionCommits);
    const recomputedSnapshot = buildMonthlySnapshot(
      month,
      snapshotRevision,
      latestFingerprint,
      current.adjustments,
      currentResults,
      current.data.closings,
      user.uid,
      startedAt,
      buildCastSalesRankingRoster(currentResults, current.data.casts, month),
    );
    assertMonthlySnapshotMatchesCurrent(snapshot, recomputedSnapshot);
    await renewAccountingFinalizeLock(month, operationId, user);
    // 呼出元の計算結果ではなく、ロック取得後の現在ソースから再計算した値だけを保存する。
    const storedSnapshot: MonthlyAccountingSnapshot = clean(recomputedSnapshot);
    await runReadyTransaction(rootRef(`accountingMonthSnapshots/${month}/${snapshotRevision}`), (existing) => {
      if (existing) throw new Error("同じ世代の月次スナップショットがすでに存在します。最新データを読み込んでください。");
      return storedSnapshot;
    }, { applyLocally: false });
    await renewAccountingFinalizeLock(month, operationId, user);
    const finalSources = await currentMonthlySources(month);
    assertMonthlySourcesReady(month, finalSources);
    const finalFingerprint = await monthlySourceFingerprint(finalSources.data, month, finalSources.adjustments, finalSources.events, finalSources.monthEvents, finalSources.deletionCommits);
    if (finalFingerprint !== snapshot.sourceFingerprint) {
      throw new Error("月次確定中に元データが更新されました。最新データを読み込み、全項目を再確認してください。");
    }
    const finalResults = calculateMonthlyAccounting(finalSources.data, month, finalSources.adjustments, finalSources.events, finalSources.monthEvents, finalSources.deletionCommits);
    const finalRecomputedSnapshot = buildMonthlySnapshot(
      month,
      snapshotRevision,
      finalFingerprint,
      finalSources.adjustments,
      finalResults,
      finalSources.data.closings,
      user.uid,
      startedAt,
      buildCastSalesRankingRoster(finalResults, finalSources.data.casts, month),
    );
    assertMonthlySnapshotMatchesCurrent(storedSnapshot, finalRecomputedSnapshot);
    const closedAt = now();
    await runReadyTransaction(rootRef(`accountingMonthStates/${month}`), (currentState) => {
      const state = currentState as AccountingMonthState | null;
      if (!state || state.status !== "closing" || state.operationId !== operationId) throw new Error("月次確定状態が変更されました。最新データを確認してください。");
      return clean({
        ...state,
        status: "closed",
        revision: Number(state.revision || 0) + 1,
        currentSnapshotRevision: snapshotRevision,
        operationId: undefined,
        closedAt,
        closedBy: user.uid,
        updatedAt: closedAt,
        updatedBy: user.uid,
      });
    }, { applyLocally: false });
    return snapshotRevision;
  } catch (error) {
    const reopenedAt = now();
    await runReadyTransaction(rootRef(`accountingMonthStates/${month}`), (currentState) => {
      const state = currentState as AccountingMonthState | null;
      if (!state || state.status !== "closing" || state.operationId !== operationId) return state;
      return clean({
        ...state,
        status: "open",
        revision: Number(state.revision || 0) + 1,
        operationId: undefined,
        reopenedAt,
        reopenedBy: user.uid,
        updatedAt: reopenedAt,
        updatedBy: user.uid,
      });
    }, { applyLocally: false }).catch(() => undefined);
    throw error;
  } finally {
    if (lockAcquired) await releaseAccountingFinalizeLock(operationId).catch(() => undefined);
  }
}

export async function reopenAccountingMonth(month: string, expectedStateRevision: number, user: User) {
  await requireUser(user, ["accounting", "op"]);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("対象月が正しくありません。");
  // 確定成功後にlock解除の応答だけ失われた場合に備え、openへ戻す前の残留lockだけを記録する。
  // open後に別処理が取得した新しいlockを誤って解放しないよう、operationIdを固定して扱う。
  const finalizeLock = (await get(rootRef("accountingFinalizeLock"))).val() as AccountingFinalizeLock | null;
  const staleOperationId = finalizeLock?.month === month ? finalizeLock.operationId : "";
  const reopenedAt = now();
  await runReadyTransaction(rootRef(`accountingMonthStates/${month}`), (current) => {
    const state = current as AccountingMonthState | null;
    if (!state || state.status !== "closed") throw new Error("確定済みの月だけ確定解除できます。");
    if (Number(state.revision || 0) !== expectedStateRevision) throw new Error("月次状態が別の端末で更新されています。最新データを読み込んでください。");
    return clean({
      ...state,
      status: "open",
      revision: Number(state.revision || 0) + 1,
      operationId: undefined,
      reopenedAt,
      reopenedBy: user.uid,
      updatedAt: reopenedAt,
      updatedBy: user.uid,
    });
  }, { applyLocally: false });
  if (staleOperationId) await releaseAccountingFinalizeLock(staleOperationId);
}

export async function cancelAccountingMonthClosing(month: string, expectedStateRevision: number, user: User) {
  await requireUser(user, ["accounting", "op"]);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("対象月が正しくありません。");
  const reopenedAt = now();
  let operationId = "";
  await runReadyTransaction(rootRef(`accountingMonthStates/${month}`), (current) => {
    const state = current as AccountingMonthState | null;
    if (!state || state.status !== "closing") throw new Error("月次確定処理中の月だけ処理を中止できます。");
    if (Number(state.revision || 0) !== expectedStateRevision) throw new Error("月次状態が別の端末で更新されています。最新データを読み込んでください。");
    operationId = state.operationId || "";
    return clean({
      ...state,
      status: "open",
      revision: Number(state.revision || 0) + 1,
      operationId: undefined,
      reopenedAt,
      reopenedBy: user.uid,
      updatedAt: reopenedAt,
      updatedBy: user.uid,
    });
  }, { applyLocally: false });
  if (operationId) await releaseAccountingFinalizeLock(operationId);
}
