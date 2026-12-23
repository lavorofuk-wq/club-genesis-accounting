"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { User } from "firebase/auth";
import { secureRandomUUID } from "@/lib/crypto-compat";
import type {
  BottleAllocation, CashReconciliation, DailyCast, DailyClosing, DailyDriverWork, DailyEmployeePayment, DailyExpense, DailyStaffWork, ExpenseCategory,
  PosClosingV3, PosItem, PosTransaction, ReconciledDailyCastInputs
} from "@/domain/gms";
import { buildDailyCasts, calculateCash, canMapAsDispatch, deriveReeditCastMapping, floorTen, floorYen, hoursBetweenQuarter, invalidTrialBeautyExpensesForRows, isCastMappingComplete, isUnapprovedClosingStatus, mergeReconciledDailyCastInputs, parsePosClosingV3, posCastReferences, posItemOccurrenceKey, rateForMonth, requiresBottleCost, restoreDailyCastBackMetadata, staffCandidatesForBusinessDate } from "@/domain/gms";
import { dailyCastIntroducer } from "@/domain/cast-monthly";
import { hasTrialDay, trialRateOnDate } from "@/domain/trial-days";
import type { AccountingWorkspaceData } from "@/domain/month-accounting";
import type { ShopDay } from "@/domain/shop-data";
import { shopRequest, ShopSubmissionUnconfirmed } from "@/lib/shop-client";
import { STAFF_MONTHLY_RATES_START_MONTH, staffMonthlyRateForMonth } from "@/domain/staff-rates";
import { calculateConfirmedCashFunding, cashFundingDraftContext, cashFundingContextDifferences, cashFundingIssues, recommendedPersonalRepayment, cashDayIssues, cashChangeImpacts, sameCashReconciliation, assertCashLedgerChange } from "@/domain/cash-funding";
import type { CashFundingContext, CashFundingInputs } from "@/domain/cash-funding";
import { duplicateClosingForNewWorkflow, existingClosingSubmissionMessage } from "@/domain/daily-edit-source";
import { projectDailyWorkAllowances } from "@/domain/daily-work-allowance-preview";
import { deleteUnapprovedClosing, submitClosing, withdrawClosing } from "@/lib/firebase/repository";
import { Card, Field, MoneyInput, Modal, StatusPill, Table, yen } from "./ui";
import { useRecoverableState, useUpdateDraftBusy } from "./update-drafts";
import { PrintPreview } from "./print-preview";
import { TrialRegistration, type TrialDraft } from "./trial-registration";

type Props = { data: AccountingWorkspaceData; user: User; busy: boolean; shop?: boolean; run: (action: () => Promise<unknown>, message: string) => Promise<boolean>; onDirtyChange?: (dirty: boolean) => void };
type TrialResult = Parameters<Parameters<typeof TrialRegistration>[0]["onRegistered"]>[0];
type PendingTrial = TrialResult & { kind: "cast" | "staff"; businessDate: string; submissionId: string };
type Stage = "json" | "details" | "cash" | "preview";
type MissingBottleCost = { transaction: PosTransaction; item: PosItem; sourceKey: string };

const expenseLabels: Record<ExpenseCategory, string> = {
  beautyTrial: "1. 体入キャスト美容室手当",
  introduction: "2. 紹介料",
  advertising: "2. 広告等",
  supplies: "3. 備品・消耗品他",
  entertainment: "4. 交際費・プレゼント等",
  liquor: "5. 酒代",
  transportOther: "6. 交通費",
  other: "7. その他"
};

const closingLabels: Record<DailyClosing["status"], string> = {
  submitted: "経理確認待ち", returned: "差戻し", approved: "承認済み", withdrawn: "取下げ"
};

function lockedMonthMessage(data: AccountingWorkspaceData, businessDate: string, shop = false) {
  const state = data.monthStates.find((row) => row.month === businessDate.slice(0, 7));
  if (shop && state?.status === "closed") return "月次確定済みです。経理またはOPに確定解除を依頼してください。";
  if (shop && state?.status === "closing") return "月次確定処理中です。完了後に最新データを読み込んでください。";
  if (state?.status === "closed") return "月次確定済みのため、再編集・取下げ・完全削除はできません。経理またはOPが月次確定を解除してください。";
  if (state?.status === "closing") return "月次確定処理中のため、再編集・取下げ・完全削除はできません。処理完了後に最新データを読み込んでください。";
  return "";
}

export function closingDeletionConfirmation(row: Pick<DailyClosing, "businessDate" | "status">) {
  return `${row.businessDate}の送信済みデータ（${closingLabels[row.status]}）を完全削除しますか？\n\nPOS原本・店舗入力・現金照合・差戻し履歴を含む、この営業日の日次データがすべて削除されます。\n削除後は復元できません。`;
}

export function jsonReimportConfirmation(previousDate: string, nextDate: string) {
  if (previousDate === nextDate) {
    return `${nextDate}のJSONを再取込します。\n\n入力済みの店舗データと補充・会社入金額・返済実績は保持し、勤務・指名本数・商品配賦などPOS由来の項目だけを新しいJSONから再計算します。現金の一致確認はやり直してください。続けますか？`;
  }
  return `${previousDate}から${nextDate}へ営業日を変更します。\n\n別営業日のデータが混ざらないよう、入力済みの店舗データ・現金照合・今回のみの特別原価はすべて初期化されます。続けますか？`;
}

export function shouldResetDailyInputsForJson(previousDate: string, nextDate: string) {
  return Boolean(previousDate && previousDate !== nextDate);
}

type PosReference = ReturnType<typeof posCastReferences>[number];

function castCandidatesOnDate(casts: AccountingWorkspaceData["casts"], businessDate: string, source: PosReference) {
  if (!businessDate || source.kind === "dispatch") return [];
  return casts.filter((row) => !row.deletedAt && row.name === source.name && (source.kind === "trial"
    ? row.status === "trial" && hasTrialDay(row, businessDate)
    : row.status !== "trial" && row.hiredAt && row.hiredAt <= businessDate && (!row.departedAt || row.departedAt >= businessDate)));
}

function hasSameNameTrial(sources: PosReference[], source: PosReference) {
  return source.kind === "trial" && sources.some((other) => other.kind === "trial" && other.id !== source.id && other.name === source.name);
}

export function retainCurrentCastMappingForJson(
  previousPos: PosClosingV3 | null,
  nextPos: PosClosingV3,
  currentMapping: Record<string, string>,
) {
  if (!previousPos || previousPos.businessDate !== nextPos.businessDate) return {};
  const previousSources = new Map(posCastReferences(previousPos).map((source) => [source.id, source] as const));
  const result: Record<string, string> = {};
  posCastReferences(nextPos).forEach((source) => {
    const previous = previousSources.get(source.id);
    if (!previous || previous.name !== source.name || previous.kind !== source.kind) return;
    const selected = currentMapping[source.id];
    if (!selected) return;
    if (selected === "dispatch") {
      if (canMapAsDispatch(source.kind)) result[source.id] = selected;
      return;
    }
    if (source.kind !== "dispatch") result[source.id] = selected;
  });
  return result;
}

export function reconcileTrialBeautyExpenses(
  expenses: DailyExpense[],
  reconciled: Pick<ReconciledDailyCastInputs, "rows" | "matches">,
) {
  return expenses.map((expense) => {
    if (expense.category !== "beautyTrial" || !expense.personId) return expense;
    const matches = reconciled.matches.filter(({ previous, next }) => previous.kind === "trial"
      && next.kind === "trial"
      && previous.masterId === expense.personId
      && (!expense.personName || previous.name === expense.personName));
    if (matches.length === 1) {
      const next = matches[0].next;
      return { ...expense, personId: next.masterId, personName: next.name, payee: next.name };
    }
    // POS人物行との対応がない名称訂正だけは、一意な同一masterIdへ追従する。
    const sameMaster = reconciled.rows.filter((row) => row.kind === "trial" && row.masterId === expense.personId);
    if (sameMaster.length === 1) {
      return { ...expense, personName: sameMaster[0].name, payee: sameMaster[0].name };
    }
    return expense;
  });
}

export function StoreWork(props: Props) {
  return props.shop ? <ShopStoreWork {...props} /> : <FullStoreWork {...props} />;
}

type ReturnedSelection = Pick<DailyClosing, "id" | "businessDate" | "updatedAt">;
type WorkflowProps = Props & { initial: DailyClosing | null; onFinished: (submitted?: boolean) => void; onDirtyChange: (dirty: boolean) => void };
type ShopTrialDrafts = Record<PendingTrial["kind"], ReturnType<typeof useRecoverableState<TrialDraft | null>>>;

function shopDraftKey(initial: DailyClosing | null) {
  return `store.shop.workflow.${initial ? initial.id + ":" + initial.updatedAt : "new"}`;
}

// 最新照合の間は体入フォームを表示しないが、退避された入力は初回描画時に復元しておく。
function ShopDailyWorkflow(props: WorkflowProps) {
  const key = shopDraftKey(props.initial);
  const cast = useRecoverableState<TrialDraft | null>(key + ".trial.cast", null);
  const staff = useRecoverableState<TrialDraft | null>(key + ".trial.staff", null);
  return <DailyWorkflow {...props} shop trialDrafts={{ cast, staff }} />;
}

// 店舗の再編集対象は参照だけを退避する。権限変更前の原本や再送済みの下書きは使わない。
function ShopStoreWork(props: Props) {
  const [selected, setSelected] = useRecoverableState<ReturnedSelection | null>("store.shop.editing", null);
  const [dirty, setDirty] = useRecoverableState("store.shop.workflowDirty", false);
  const [submitted, setSubmitted] = useState<ReturnedSelection | null>(null);
  const returned = props.data.closings.filter((row) => row.status === "returned"
    && !(row.id === submitted?.id && row.updatedAt === submitted.updatedAt));
  const initial = selected ? returned.find((row) => row.id === selected.id && row.businessDate === selected.businessDate
    && row.updatedAt === selected.updatedAt) : null;
  const finish = (saved = false) => {
    if (saved && selected) setSubmitted(selected);
    setSelected(null); setDirty(false);
  };
  useEffect(() => {
    props.onDirtyChange?.(dirty);
    return () => props.onDirtyChange?.(false);
  }, [props.onDirtyChange, dirty]);
  return <div className="grid">
    {initial === undefined
      ? <div className="notice warn" role="alert">差戻しの状態が変わりました。最新の差戻し一覧を確認してください。
        <button className="button secondary mini" disabled={props.busy} onClick={() => finish()}>営業日データ作成に戻る</button>
      </div>
      : <ShopDailyWorkflow key={initial ? `${initial.id}:${initial.updatedAt}` : "new"} {...props} initial={initial} onFinished={finish} onDirtyChange={setDirty} />}
    <Card title="差戻し">
      <Table headers={["営業日", "差戻し理由", "操作"]} empty="差戻し中のデータはありません。">
        {returned.map((row) => {
          const lock = lockedMonthMessage(props.data, row.businessDate, true);
          const current = row.id === initial?.id;
          return <tr key={row.id}>
            <td>{row.businessDate}</td><td className="wrap-cell">{row.returnReason || "—"}</td>
            <td><button className="button secondary mini" disabled={props.busy || current || Boolean(lock)} onClick={() => {
              if (props.busy || current || lock) return;
              if (dirty && !window.confirm("現在の未保存の入力を破棄し、差戻しデータを再編集しますか？")) return;
              setSelected({ id: row.id, businessDate: row.businessDate, updatedAt: row.updatedAt });
            }}>{current ? "再編集中" : "再編集"}</button>{lock && <small>{lock}</small>}</td>
          </tr>;
        })}
      </Table>
    </Card>
  </div>;
}

function FullStoreWork(props: Props) {
  const [preview, setPreview] = useState<DailyClosing | null>(null);
  const [editing, setEditing] = useRecoverableState<DailyClosing | null>("store.editing", null);
  const [workflowDirty, setWorkflowDirty] = useRecoverableState("store.workflowDirty", false);
  const beginEditing = (row: DailyClosing) => {
    if (lockedMonthMessage(props.data, row.businessDate)) return;
    if (workflowDirty && !window.confirm("現在入力中の営業日データは保存されていません。破棄して別の送信済みデータを再編集しますか？")) return;
    setEditing(row);
  };
  const deleteClosing = async (row: DailyClosing) => {
    if (!window.confirm(closingDeletionConfirmation(row))) return;
    let deletionCommitted = false;
    await props.run(
      async () => {
        await deleteUnapprovedClosing(row.id, {
          businessDate: row.businessDate,
          updatedAt: row.updatedAt,
          checksum: row.checksum,
          submissionId: row.submissionId,
        }, props.user);
        deletionCommitted = true;
      },
      `${row.businessDate}の送信済みデータを完全削除しました。`,
    );
    if (deletionCommitted && editing?.id === row.id) {
      setEditing(null);
      setWorkflowDirty(false);
    }
  };
  useEffect(() => {
    props.onDirtyChange?.(workflowDirty);
    return () => props.onDirtyChange?.(false);
  }, [props.onDirtyChange, workflowDirty]);
  const cashReviewRows = props.data.closings.map((row) => ({ row, issues: cashDayIssues(row, props.data.closings) }))
    .filter(({ issues }) => issues.length > 0).sort((a, b) => a.row.businessDate.localeCompare(b.row.businessDate));
  return <div className="grid">
    <DailyWorkflow key={editing?.id || "new"} {...props} initial={editing} onFinished={() => setEditing(null)} onDirtyChange={setWorkflowDirty} />
    {cashReviewRows.length > 0 && <Card title="現金管理の未入力・要確認営業日" description="日付順に記録を確認してください。後続日の実績は自動変更しません。">
      <Table headers={["営業日", "状態", "確認内容", "操作"]}>{cashReviewRows.map(({ row, issues }) => {
        const lock = lockedMonthMessage(props.data, row.businessDate);
        return <tr key={row.id}><td>{row.businessDate}</td><td>{closingLabels[row.status]}</td><td className="wrap-cell">{issues.map((issue) => <div key={issue}>{issue}</div>)}</td><td>{lock ? <small>{lock}</small> : ["returned", "withdrawn"].includes(row.status)
          ? <button className="button secondary mini" disabled={props.busy} onClick={() => beginEditing(row)}>この営業日の入力を確認</button>
          : <small>{row.status === "approved" ? "経理またはOPが差し戻した後、再編集してください。" : "送信済み一覧から取下げた後、再編集してください。"}</small>}</td></tr>;
      })}</Table>
    </Card>}
    <div id="store-sent-data"><Card title="送信済みデータ" description="店舗データと現金照合プレビューを営業日ごとに保管します。経理未承認のデータは完全削除できます。">
      <Table headers={["営業日", "状態", "売上", "現金残額", "現金確認", "個人立替未返済", "差戻し理由", "操作"]}>
        {props.data.closings.map((row) => {
          const monthLock = lockedMonthMessage(props.data, row.businessDate);
          const updateDisabled = props.busy || Boolean(monthLock);
          return <tr key={row.id}>
            <td>{row.businessDate}</td>
            <td><StatusPill tone={row.status === "approved" ? "good" : row.status === "returned" ? "danger" : row.status === "submitted" ? "warn" : "neutral"}>{closingLabels[row.status]}</StatusPill></td>
            <td>{yen.format(row.sales.totalSales)}</td>
            <td>{yen.format(row.cash.expectedClosingCash)}<br /><small>保存済み計算残額</small></td>
            <td><StatusPill tone={cashDayIssues(row, props.data.closings).length === 0 ? "good" : "warn"}>{cashDayIssues(row, props.data.closings).length === 0 ? "現金確認済み" : "要確認"}</StatusPill></td>
            <td>{row.cash.funding ? yen.format(row.cash.funding.closingPersonalDebt) : "未入力"}</td>
            <td className="wrap-cell">{row.returnReason || "—"}</td>
            <td><div className="row-actions">
              {["returned", "withdrawn"].includes(row.status) && <button className="button secondary mini" disabled={updateDisabled} title={monthLock || undefined} onClick={() => beginEditing(row)}>再編集</button>}
              {["submitted", "returned"].includes(row.status) && <button className="button secondary mini" disabled={updateDisabled} title={monthLock || undefined} onClick={() => { if (window.confirm(`${row.businessDate}の送信を取り下げますか？`)) void props.run(() => withdrawClosing(row.id, { businessDate: row.businessDate, updatedAt: row.updatedAt, checksum: row.checksum, submissionId: row.submissionId }, props.user), "送信を取り下げました。再編集できます。"); }}>取下げ</button>}
              {isUnapprovedClosingStatus(row.status) && <button className="button danger mini" disabled={updateDisabled} title={monthLock || undefined} onClick={() => void deleteClosing(row)}>完全削除</button>}
              <button type="button" className="text-button" onClick={() => setPreview(row)}>プレビュー</button>
              {monthLock && <small className="text-danger">{monthLock}</small>}
            </div></td>
          </tr>;
        })}
      </Table>
    </Card></div>
    {preview && <PrintPreview title={`GMS 営業日次データ ${preview.businessDate}`} onClose={() => setPreview(null)}><DailyPreview closing={preview} allowancePreview={projectDailyWorkAllowances(props.data, preview)} /></PrintPreview>}
  </div>;
}


export type DailyTransportDraftConflict = { index: number; name: string; draftAmount: number; storedAmount: number };

/** 再送時のサーバー照合と同じ人物対応で、廃止した日次送迎の未保存差分だけを抽出する。 */
export function dailyTransportDraftConflicts(initial: DailyClosing | null, rows: DailyCast[]): DailyTransportDraftConflict[] {
  if (!initial) return [];
  const preserved = mergeReconciledDailyCastInputs(initial.casts || [], rows.map((row) => ({ ...row, transportFee: 0 })), initial.posSnapshot).rows;
  return rows.flatMap((row, index) => {
    const storedAmount = preserved[index]?.transportFee || 0;
    return row.transportFee === storedAmount ? [] : [{ index, name: row.name, draftAmount: row.transportFee, storedAmount }];
  });
}

export function restoreDailyTransportDraftRows(initial: DailyClosing | null, rows: DailyCast[]): DailyCast[] {
  const conflicts = new Map(dailyTransportDraftConflicts(initial, rows).map((row) => [row.index, row.storedAmount]));
  return rows.map((row, index) => conflicts.has(index) ? { ...row, transportFee: conflicts.get(index)! } : row);
}

export function DailyTransportDraftRecovery({ conflicts, disabled, onRestore }: {
  conflicts: DailyTransportDraftConflict[]; disabled: boolean; onRestore: () => void;
}) {
  const [open, setOpen] = useState(false);
  if (!conflicts.length) return null;
  const amounts = <Table headers={["キャスト", "復元した未保存入力", "保存済みの日次原本"]}>{conflicts.map((row) => <tr key={row.index}><td>{row.name}</td><td>{yen.format(row.draftAmount)}</td><td>{yen.format(row.storedAmount)}</td></tr>)}</Table>;
  return <div className="notice warn">
    <strong>送迎の旧未保存入力があります。</strong><p>日次の送迎代は現在変更できません。未保存額を確認して日次原本の金額へ戻すと、再送できます。ほかの入力はそのまま保持します。</p>
    {amounts}<button type="button" className="button secondary mini top-gap" disabled={disabled} onClick={() => { if (!disabled) setOpen(true); }}>旧未保存の送迎入力を確認</button>
    {open && <Modal title="送迎の旧未保存入力を確認" disabled={disabled} onClose={() => setOpen(false)}>
      <p>未保存の送迎額を控えてください。日次を送信した後、店舗作業の「送迎」で登録・変更してください。</p>
      {amounts}<p>この下書きの送迎額だけを、保存済み日次原本の金額へ戻します。日払い・立替・売上・経費などは変更しません。</p>
      <div className="actions"><button type="button" className="button" disabled={disabled} onClick={() => { if (disabled) return; onRestore(); setOpen(false); }}>原本の送迎額へ戻す</button><button type="button" className="button secondary" disabled={disabled} onClick={() => setOpen(false)}>入力を保持して戻る</button></div>
    </Modal>}
  </div>;
}


export type DailyBeautyDraftConflict = { index: number; name: string; draftAmount: number; storedAmount: number };

/** 旧画面の再編集下書きに残った美容室手当の差分を、日次原本の本人対応で確認する。 */
export function dailyBeautyDraftConflicts(initial: DailyClosing | null, rows: DailyCast[]): DailyBeautyDraftConflict[] {
  if (!initial) return [];
  const preserved = mergeReconciledDailyCastInputs(initial.casts || [], rows.map((row) => ({ ...row, beautyAllowance: 0 })), initial.posSnapshot).rows;
  return rows.flatMap((row, index) => {
    const storedAmount = preserved[index]?.beautyAllowance || 0;
    return row.beautyAllowance === storedAmount ? [] : [{ index, name: row.name, draftAmount: row.beautyAllowance, storedAmount }];
  });
}

export function restoreDailyBeautyDraftRows(initial: DailyClosing | null, rows: DailyCast[]): DailyCast[] {
  const conflicts = new Map(dailyBeautyDraftConflicts(initial, rows).map((row) => [row.index, row.storedAmount]));
  return rows.map((row, index) => conflicts.has(index) ? { ...row, beautyAllowance: conflicts.get(index)! } : row);
}

export function DailyBeautyDraftRecovery({ conflicts, disabled, onRestore }: {
  conflicts: DailyBeautyDraftConflict[]; disabled: boolean; onRestore: () => void;
}) {
  const [open, setOpen] = useState(false);
  if (!conflicts.length) return null;
  const amounts = <Table headers={["キャスト", "復元した未保存入力", "保存済みの日次原本"]}>{conflicts.map((row) => <tr key={row.index}><td>{row.name}</td><td>{yen.format(row.draftAmount)}</td><td>{yen.format(row.storedAmount)}</td></tr>)}</Table>;
  return <div className="notice warn">
    <strong>美容室手当の旧未保存入力があります。</strong><p>日次の美容室手当は現在変更できません。未保存の可否を確認して日次原本の金額へ戻すと、再送できます。ほかの入力は保持します。</p>
    {amounts}<button type="button" className="button secondary mini top-gap" disabled={disabled} onClick={() => { if (!disabled) setOpen(true); }}>旧未保存の美容室手当を確認</button>
    {open && <Modal title="美容室手当の旧未保存入力を確認" disabled={disabled} onClose={() => setOpen(false)}>
      <p>未保存の可否を控えてください。日次を送信した後、店舗作業の「美容室手当」で登録・変更してください。</p>
      {amounts}<p>この下書きの美容室手当だけを、保存済み日次原本の金額へ戻します。体入美容室の経費・日払い・立替・売上などは変更しません。</p>
      <div className="actions"><button type="button" className="button" disabled={disabled} onClick={() => { if (disabled) return; onRestore(); setOpen(false); }}>原本の美容室手当へ戻す</button><button type="button" className="button secondary" disabled={disabled} onClick={() => setOpen(false)}>入力を保持して戻る</button></div>
    </Modal>}
  </div>;
}

async function readShopDay(pos: PosClosingV3, initial: DailyClosing | null) {
  if (initial && initial.businessDate !== pos.businessDate) throw new Error("差戻しの営業日と一致しません。最新データを確認してください。");
  return shopRequest<ShopDay>("day", {
    businessDate: pos.businessDate,
    references: posCastReferences(pos).map(({ name, kind }) => ({ name, kind })),
    items: pos.transactions.flatMap((transaction) => transaction.items
      .filter((item) => item.category === "champagneWine" || item.category === "keepBottle")
      .map((item) => ({ kind: item.category, name: item.label, salePrice: item.price }))),
    closingId: initial?.id,
    expectedUpdatedAt: initial?.updatedAt,
  });
}

type ShopLookup = { workspace: AccountingWorkspaceData; pos: PosClosingV3 } & (
  | { day: ShopDay; error?: never }
  | { error: string; day?: never }
);
const shopDuplicate = "この営業日は登録済みです。差戻し中の場合は「差戻し」から再編集してください。それ以外の訂正は経理またはOPに依頼してください。";

type ShopReceipt = Pick<DailyClosing, "id" | "businessDate" | "submissionId" | "checksum"> & {
  receipt: string; expectedUpdatedAt?: string;
};

async function confirmShopReceipt(proof: ShopReceipt) {
  const confirmed = await shopRequest<boolean>("submitReceipt", proof).catch(() => false);
  if (confirmed !== true) throw new ShopSubmissionUnconfirmed();
}

function DailyWorkflow({ data: workspace, shop = false, user, busy, run, initial, onFinished, onDirtyChange, trialDrafts }: WorkflowProps & { trialDrafts?: ShopTrialDrafts }) {
  // 再編集対象とその入力を同じキーで復元し、別営業日の下書きを混在させない。
  const draftKey = shop ? shopDraftKey(initial) : `store.workflow.${initial?.id || "new"}`;
  const [stage, setStage] = useRecoverableState<Stage>(`${draftKey}.stage`, initial?.posSnapshot ? "details" : "json");
  const [pos, setPos] = useRecoverableState<PosClosingV3 | null>(`${draftKey}.pos`, initial?.posSnapshot || null);
  const [lookup, setLookup] = useState<ShopLookup | null>(null);
  const [pendingReceipt, setPendingReceipt] = useState<ShopReceipt | null>(null);
  const current = shop && pos && lookup?.workspace === workspace && lookup.pos === pos ? lookup : null;
  const data = current?.day?.data ?? workspace;
  // 差戻し・下書き復元・体入保存後も、対象日と最新の権限に対応する候補だけを使う。
  useEffect(() => {
    if (!shop || !pos || current) return;
    let active = true;
    void readShopDay(pos, initial).then((day) => {
      if (!active) return;
      // 入力を再開した後に以前の送信の受領確認で新しい編集を消さない。
      if (!day.duplicate) setPendingReceipt(null);
      setLookup({ workspace, pos, day });
    }, (reason: unknown) => {
      if (active) setLookup({ workspace, pos, error: reason instanceof Error ? reason.message : "営業日の情報を取得できません。" });
    });
    return () => { active = false; };
  }, [shop, pos, workspace, initial, current]);
  const waitingForDay = Boolean(shop && pos && !current?.day);
  const [mapping, setMapping] = useRecoverableState<Record<string, string>>(`${draftKey}.mapping`, () => deriveReeditCastMapping(initial));
  const [allowInitialSnapshotMapping, setAllowInitialSnapshotMapping] = useRecoverableState(`${draftKey}.allowInitialSnapshotMapping`, Boolean(initial?.posSnapshot));
  const [specialCosts, setSpecialCosts] = useRecoverableState<Record<string, number>>(`${draftKey}.specialCosts`, () => initialStoredBottleCosts(initial));
  const [castRows, setCastRows] = useRecoverableState<DailyCast[]>(`${draftKey}.castRows`, () => initial?.posSnapshot
    ? restoreDailyCastBackMetadata(initial.posSnapshot, initial.casts || [])
    : initial?.casts || []);
  const [castRowsSourcePos, setCastRowsSourcePos] = useRecoverableState<PosClosingV3 | null>(`${draftKey}.castRowsSourcePos`, initial?.posSnapshot || null);
  const [unmatchedCastDrafts, setUnmatchedCastDrafts] = useRecoverableState<DailyCast[]>(`${draftKey}.unmatchedCastDrafts`, []);
  const [staffWork, setStaffWork] = useRecoverableState<DailyStaffWork[]>(`${draftKey}.staffWork`, () => initial?.staffWork || []);
  const [editedTrialStaff, setEditedTrialStaff] = useRecoverableState<string[]>(`${draftKey}.editedTrialStaff`, []);
  const [pendingTrial, setPendingTrial] = useRecoverableState<PendingTrial | null>(`${draftKey}.pendingTrial`, null);
  const [employeePayments, setEmployeePayments] = useRecoverableState<DailyEmployeePayment[]>(`${draftKey}.employeePayments`, () => initial?.employeePayments || []);
  const [employeeId, setEmployeeId] = useRecoverableState(`${draftKey}.employeeId`, "");
  const [employeeAmount, setEmployeeAmount] = useRecoverableState(`${draftKey}.employeeAmount`, 0);
  const [staffId, setStaffId] = useRecoverableState(`${draftKey}.staffId`, "");
  const [staffStart, setStaffStart] = useRecoverableState(`${draftKey}.staffStart`, "20:00");
  const [staffEnd, setStaffEnd] = useRecoverableState(`${draftKey}.staffEnd`, "02:00");
  const [driverWork, setDriverWork] = useRecoverableState<DailyDriverWork[]>(`${draftKey}.driverWork`, initial?.drivers || []);
  const [expenses, setExpenses] = useRecoverableState<DailyExpense[]>(`${draftKey}.expenses`, initial?.expenses || []);
  const [expenseCategory, setExpenseCategory] = useRecoverableState<ExpenseCategory>(`${draftKey}.expenseCategory`, "supplies");
  const [expensePayee, setExpensePayee] = useRecoverableState(`${draftKey}.expensePayee`, "");
  const [expensePersonId, setExpensePersonId] = useRecoverableState(`${draftKey}.expensePersonId`, "");
  const [expenseAmount, setExpenseAmount] = useRecoverableState(`${draftKey}.expenseAmount`, 0);
  const [dispatchStaffPayment, setDispatchStaffPayment] = useRecoverableState(`${draftKey}.dispatchStaffPayment`, initial?.dispatchStaffPayment || 0);
  const [dispatchCastPayment, setDispatchCastPayment] = useRecoverableState(`${draftKey}.dispatchCastPayment`, initial?.dispatchCastPayment || 0);
  const [dispatchFee, setDispatchFee] = useRecoverableState(`${draftKey}.dispatchFee`, initial?.dispatchFee || 0);
  const [liquorDeliveryAmount, setLiquorDeliveryAmount] = useRecoverableState(`${draftKey}.liquorDeliveryAmount`, initial?.liquorDeliveryAmount || 0);
  const [draftFloat, setCashFloat] = useRecoverableState(`${draftKey}.cashFloat`, initial?.cash.cashFloat ?? data.cashFloat);
  const cashFloat = shop ? initial?.cash.cashFloat ?? data.cashFloat : draftFloat;
  // 旧退避キーは消費するが、廃止した実在高を計算・確認・送信には使わない。
  const [, setLegacyActualCash] = useRecoverableState(`${draftKey}.actualCash`, 0);
  useEffect(() => { setLegacyActualCash(0); }, [setLegacyActualCash]);
  // 過去版の退避0円は「実績未入力の初期値」と区別できないため、新しい実績へ自動転記しない。
  const [previousCompanyDraft, setPreviousCompanyDraft] = useRecoverableState<number | undefined>(`${draftKey}.companyReplenishment`, undefined);
  const [previousPersonalDraft, setPreviousPersonalDraft] = useRecoverableState<number | undefined>(`${draftKey}.personalReplenishment`, undefined);
  const [previousTransferDraft, setPreviousTransferDraft] = useRecoverableState<number | undefined>(`${draftKey}.companyTransfer`, undefined);
  const [companyReplenishment, setCompanyReplenishment] = useRecoverableState<number | null>(`${draftKey}.cashFunding2.companyReplenishment`, initial ? initial.cash.funding?.companyReplenishment ?? null : 0);
  const [personalReplenishment, setPersonalReplenishment] = useRecoverableState<number | null>(`${draftKey}.cashFunding2.personalReplenishment`, initial ? initial.cash.funding?.personalReplenishment ?? null : 0);
  const [companyTransfer, setCompanyTransfer] = useRecoverableState<number | null>(`${draftKey}.cashFunding2.companyTransfer`, initial ? initial.cash.funding?.companyTransfer ?? null : 0);
  const [personalRepayment, setPersonalRepayment] = useRecoverableState<number | null>(`${draftKey}.personalRepayment`, initial?.cash.funding?.personalRepayment ?? null);
  const [openingPersonalDebt, setOpeningPersonalDebt] = useRecoverableState<number | null>(`${draftKey}.openingPersonalDebt`, initial?.cash.funding?.openingPersonalDebt ?? null);
  const [cashRevisionReason, setCashRevisionReason] = useRecoverableState(`${draftKey}.cashRevisionReason`, "");
  const [confirmedCashKey, setConfirmedCashKey] = useState("");
  const [confirmedContextKey, setConfirmedContextKey] = useState("");
  const [error, setError] = useState("");
  const [jsonReading, setJsonReading] = useState(false);
  useUpdateDraftBusy(`${draftKey}.jsonReading`, jsonReading);
  const jsonImportSequence = useRef(0);
  const latestClosings = useRef(workspace.closings);
  latestClosings.current = workspace.closings;
  const hasUnsavedDailyData = Boolean(initial || pos);
  useEffect(() => {
    onDirtyChange(hasUnsavedDailyData);
    return () => onDirtyChange(false);
  }, [hasUnsavedDailyData, onDirtyChange]);
  const references = useMemo(() => pos ? posCastReferences(pos) : [], [pos]);
  const cancelledCastIds = useMemo(() => new Set(data.archivedCasts.filter((cast) => cast.entryCancelledAt).map((cast) => cast.id)), [data.archivedCasts]);
  const hasCancelledMapping = references.some((source) => cancelledCastIds.has(mapping[source.id]));
  const missingBottles = useMemo<MissingBottleCost[]>(() => pos ? pos.transactions.flatMap((transaction) => transaction.items.flatMap((item, itemIndex) => {
    if (!requiresBottleCost(transaction, item, mapping)) return [];
    if (data.liquor.some((row) => row.kind === item.category && row.name === item.label && row.salePrice === item.price)) return [];
    return [{ transaction, item, sourceKey: posItemOccurrenceKey(transaction, itemIndex) }];
  })) : [], [data.liquor, mapping, pos]);
  const month = pos?.businessDate.slice(0, 7) || "";

  const activeOnBusinessDate = (hiredAt?: string, departedAt?: string) => Boolean(pos && hiredAt && hiredAt <= pos.businessDate && (!departedAt || departedAt >= pos.businessDate));
  const staffCandidates = staffCandidatesForBusinessDate(data.staff, data.archivedStaff, pos?.businessDate || "").filter((row) => row.employmentType !== "employee");
  const employeeCandidates = data.staff.filter((row) => row.employmentType === "employee" && !row.deletedAt
    && row.status !== "trial" && activeOnBusinessDate(row.hiredAt, row.departedAt));
  const candidates = (source: PosReference) => castCandidatesOnDate(data.casts, pos?.businessDate || "", source);
  const trialAssignedElsewhere = (source: PosReference, masterId: string) => source.kind === "trial" && references.some((other) =>
    other.kind === "trial" && other.id !== source.id && mapping[other.id] === masterId);
  const initialSnapshotFor = (source: (typeof references)[number]) => {
    if (!allowInitialSnapshotMapping || !initial || !pos || initial.businessDate !== pos.businessDate) return undefined;
    const snapshot = initial.casts.find((row) => row.posCastId === source.id);
    if (!snapshot?.masterId || mapping[source.id] !== snapshot.masterId || cancelledCastIds.has(snapshot.masterId)) return undefined;
    return snapshot.name === source.name && snapshot.kind === source.kind ? snapshot : undefined;
  };
  const mappingIssue = (source: (typeof references)[number]) => {
    const selected = mapping[source.id];
    if (!selected) return shop && source.kind === "regular" && !candidates(source).length
      ? "在籍データを確認できません。経理またはOPに登録を依頼してください。" : "未照合";
    if (cancelledCastIds.has(selected)) return source.kind === "regular"
      ? "入店取消済みの在籍キャストです。正しい在籍キャストを選んでください。実際の勤務が体入の場合は、POSで勤務区分を訂正し、再出力した同じ営業日のJSONを取り込んでください。"
      : "入店取消済みのキャストです。正しいキャストを選んでください。";
    if (selected === "dispatch") return canMapAsDispatch(source.kind) ? "" : "在籍キャストは派遣として処理できません";
    if (source.kind === "dispatch") return "派遣キャストとして再照合してください";
    if (trialAssignedElsewhere(source, selected)) return "同じ体入キャストを複数のPOS行に割り当てることはできません。";
    return candidates(source).some((row) => row.id === selected) || Boolean(initialSnapshotFor(source))
      ? ""
      : "選択済みデータが現在の営業日・名前・区分と一致しません";
  };
  const mappingComplete = isCastMappingComplete(references, mapping) && references.every((source) => !mappingIssue(source));
  const unmatchedTrialTargets = references.filter((source) => source.kind === "trial" && mappingIssue(source))
    .map(({ id, name }) => ({ id, name }));
  const costsComplete = missingBottles.every((bottle) => {
    const value = specialCostValue(specialCosts, bottle);
    return value !== undefined && Number.isFinite(value) && value >= 0;
  });
  const invalidTrialBeautyExpenses = invalidTrialBeautyExpensesForRows(expenses, castRows);
  const workflowLock = lockedMonthMessage(data, pos?.businessDate || initial?.businessDate || "", shop);
  const duplicateClosing = duplicateClosingForNewWorkflow(pos?.businessDate || "", initial, data.closings);
  const duplicateMessage = shop ? (current?.day?.duplicate || duplicateClosing ? shopDuplicate : "")
    : duplicateClosing ? existingClosingSubmissionMessage(duplicateClosing) : "";
  const registrationBusy = busy || jsonReading || waitingForDay || Boolean(pendingTrial);
  useEffect(() => {
    if ((workflowLock || hasCancelledMapping) && stage !== "json") setStage("json");
  }, [stage, workflowLock, hasCancelledMapping]);

  const hydrateMapping = (closing: PosClosingV3, casts = data.casts) => {
    const auto: Record<string, string> = {};
    const retainedMapping = retainCurrentCastMappingForJson(pos, closing, mapping);
    const reeditSourcePos = initial?.businessDate === closing.businessDate
      ? initial.posSnapshot || closing
      : undefined;
    const savedMapping = initial && reeditSourcePos
      ? deriveReeditCastMapping({ businessDate: initial.businessDate, casts: initial.casts, posSnapshot: reeditSourcePos })
      : {};
    const savedReferences = new Map(reeditSourcePos
      ? posCastReferences(reeditSourcePos).map((source) => [source.id, source] as const)
      : []);
    const sources = posCastReferences(closing);
    sources.forEach((source) => {
      if (retainedMapping[source.id]) {
        auto[source.id] = retainedMapping[source.id];
        return;
      }
      if (source.kind === "dispatch") auto[source.id] = "dispatch";
      else {
        const savedSource = savedReferences.get(source.id);
        if (savedSource?.name === source.name
          && savedSource.kind === source.kind
          && savedMapping[source.id]) {
          auto[source.id] = savedMapping[source.id];
          return;
        }
        // 同日に同名の体入がいる場合は、POS・マスタのどちらが複数でも自動決定しない。
        if (hasSameNameTrial(sources, source)) return;
        const matches = castCandidatesOnDate(casts, closing.businessDate, source);
        if (matches.length === 1) auto[source.id] = matches[0].id;
      }
    });
    setMapping(auto);
  };

  const resetDailyInputsForDifferentDate = () => {
    setPendingReceipt(null);
    trialDrafts?.cast[1](null);
    trialDrafts?.staff[1](null);
    setSpecialCosts({});
    setCastRows([]);
    setCastRowsSourcePos(null);
    setUnmatchedCastDrafts([]);
    setStaffWork([]);
    setEditedTrialStaff([]);
    setPendingTrial(null);
    setEmployeePayments([]);
    setEmployeeId("");
    setEmployeeAmount(0);
    setStaffId("");
    setStaffStart("20:00");
    setStaffEnd("02:00");
    setDriverWork([]);
    setExpenses([]);
    setExpenseCategory("supplies");
    setExpensePayee("");
    setExpensePersonId("");
    setExpenseAmount(0);
    setDispatchStaffPayment(0);
    setDispatchCastPayment(0);
    setDispatchFee(0);
    setLiquorDeliveryAmount(0);
    setCashFloat(data.cashFloat);
    setLegacyActualCash(0);
    setCompanyReplenishment(0);
    setPersonalReplenishment(0);
    setCompanyTransfer(0);
    setPreviousCompanyDraft(undefined);
    setPreviousPersonalDraft(undefined);
    setPreviousTransferDraft(undefined);
    setPersonalRepayment(null);
    setOpeningPersonalDebt(null);
    setCashRevisionReason("");
    setConfirmedCashKey("");
    setConfirmedContextKey("");
  };

  const ensureCurrentReferences = () => {
    if (!mappingComplete) {
      setError("照合済みのキャストデータが現在の営業日・名前・区分と一致しません。この画面で再照合してください。入力済みの店舗データは保持されています。");
      setStage("json");
      return false;
    }
    if (!costsComplete) {
      setError("今回のみの酒代原価が未入力、または正しくありません。JSON取込画面で確認してください。");
      setStage("json");
      return false;
    }
    if (unmatchedCastDrafts.length > 0) {
      setError("自動で引き継げなかったキャスト入力があります。店舗データ画面の「引継ぎ保留」を確認してください。");
      setStage("details");
      return false;
    }
    if (invalidTrialBeautyExpenses.length > 0) {
      setError("体入キャストとの紐付けを確認できない美容室手当経費があります。対象行を削除し、現在の体入キャストを選び直してください。");
      setStage("details");
      return false;
    }
    const invalidRate = [...castRows, ...staffWork].find((row) => row.kind === "trial" && (!Number.isSafeInteger(row.hourlyRate) || row.hourlyRate <= 0));
    if (invalidRate) {
      setError(`${invalidRate.name}の体入時給は1円以上の整数を入力してください。`);
      setStage("details");
      return false;
    }
    return true;
  };

  const createRows = () => {
    if (!pos || registrationBusy) return;
    if (workflowLock) return setError(workflowLock);
    if (duplicateMessage) return setError(duplicateMessage);
    if (!mappingComplete) return setError("未照合、または現在の営業日・名前・区分と一致しないキャストがあります。再照合してください。");
    if (!costsComplete) return setError("今回のみの酒代原価をすべて入力してください。");
    const details = Object.fromEntries(references.map((source) => {
      if (mapping[source.id] === "dispatch") return [source.id, { masterId: "", name: source.name, kind: "dispatch" as const, hourlyRate: 0 }];
      const cast = candidates(source).find((row) => row.id === mapping[source.id]);
      const savedSnapshot = initialSnapshotFor(source);
      if (savedSnapshot) return [source.id, {
        masterId: savedSnapshot.masterId,
        name: savedSnapshot.name,
        kind: savedSnapshot.kind,
        hourlyRate: shop && source.kind !== "trial" ? 0 : savedSnapshot.hourlyRate,
        introducer: shop ? undefined : savedSnapshot.introducer
      }];
      return [source.id, {
        masterId: cast?.id || "", name: cast?.name || source.name, kind: source.kind,
        hourlyRate: source.kind === "trial" ? trialRateOnDate(cast, pos.businessDate) : shop ? 0 : rateForMonth(cast?.hourlyRates || {}, month),
        introducer: shop ? undefined : dailyCastIntroducer(cast, month, data.introducers),
      }];
    }));
    const generatedRows = buildDailyCasts(pos, details, data.liquor, occurrenceSpecialCosts(pos, specialCosts));
    const draftRows = [...unmatchedCastDrafts, ...castRows].filter((row, index, rows) => rows.findIndex((candidate) =>
      candidate.posCastId === row.posCastId
      && candidate.name === row.name
      && candidate.kind === row.kind) === index);
    const reconciled = mergeReconciledDailyCastInputs(draftRows, generatedRows, castRowsSourcePos, {
      preserveRecordedDailyPayments: Boolean(initial),
    });
    setCastRows(reconciled.rows);
    setCastRowsSourcePos(pos);
    setUnmatchedCastDrafts(reconciled.unmatchedPrevious);
    setExpenses((current) => reconcileTrialBeautyExpenses(current, reconciled));
    setStage("details");
    setError(reconciled.unmatchedPrevious.length > 0
      ? "新しいPOSデータへ自動で引き継げなかったキャスト入力があります。内容を確認するまで送信できません。"
      : "");
  };

  const updateCast = (posId: string, patch: Partial<DailyCast>) => setCastRows((rows) => rows.map((row) => row.posCastId === posId ? { ...row, ...patch } : row));
  const updateStaff = (row: DailyStaffWork, patch: Partial<Pick<DailyStaffWork, "hourlyRate" | "dailyPayment">>) => {
    if (row.kind === "trial") setEditedTrialStaff((ids) => ids.includes(row.staffId) ? ids : [...ids, row.staffId]);
    setStaffWork((rows) => rows.map((item) => item.staffId === row.staffId ? { ...item, ...patch } : item));
  };
  const addStaffWork = (id: string, startTime: string, endTime: string, fromRegistration = false) => {
    const staff = staffCandidates.find((row) => row.id === id);
    if (!staff) return setError("スタッフを選択してください。");
    const validTime = (value: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
    if (!validTime(startTime) || !validTime(endTime)) return setError("スタッフの出勤時刻と退勤時刻を正しく入力してください。");
    const hours = hoursBetweenQuarter(startTime, endTime);
    if (hours <= 0) return setError("スタッフの出勤時刻と退勤時刻を正しく入力してください。");
    const recordedWork = initial?.staffWork.find((row) => row.staffId === staff.id);
    const currentWork = staffWork.find((row) => row.staffId === staff.id);
    const keepTrialInputs = staff.status === "trial" && (recordedWork?.kind === "trial" || editedTrialStaff.includes(id));
    const savedRate = keepTrialInputs ? currentWork?.hourlyRate ?? recordedWork?.hourlyRate : undefined;
    const rate = staff.status === "trial" ? savedRate ?? trialRateOnDate(staff, pos?.businessDate || "")
      : shop ? 0 : month < STAFF_MONTHLY_RATES_START_MONTH ? recordedWork?.hourlyRate ?? currentWork?.hourlyRate ?? staff.hourlyRate ?? 0
        : staffMonthlyRateForMonth(staff, month);
    if ((!shop || staff.status === "trial") && (!Number.isFinite(rate) || rate <= 0)) return setError(shop
      ? `${staff.name}の体入時給を確認できません。経理またはOPに確認を依頼してください。`
      : `${staff.name}の${staff.status === "trial" ? "体入時給" : `${month}月度の時給`}が未設定です。共通フォームで正しい時給を確認してください。`);
    // 勤務を追加し直しても支払実績は再計算しない。明示的に修正した日払いも維持する。
    const dailyPayment = staff.status === "trial" && !recordedWork && !keepTrialInputs
      ? floorYen(rate * hours) : currentWork?.dailyPayment ?? recordedWork?.dailyPayment ?? 0;
    setStaffWork((rows) => [...rows.filter((row) => row.staffId !== staff.id), { staffId: staff.id, name: staff.name, kind: staff.status === "trial" ? "trial" : "regular", startTime, endTime, hours, hourlyRate: rate, dailyPayment }]);
    if (!fromRegistration) setStaffId("");
    setError("");
  };
  const addStaff = () => addStaffWork(staffId, staffStart, staffEnd);
  const addExpense = () => {
    const trial = castRows.find((row) => row.posCastId === expensePersonId && row.kind === "trial");
    const payee = expenseCategory === "beautyTrial" ? trial?.name || "" : expensePayee.trim();
    if (!payee || expenseAmount <= 0) return setError("経費の支払先と金額を入力してください。");
    setExpenses((rows) => [...rows, { id: secureRandomUUID(), category: expenseCategory, payee, amount: expenseAmount, personId: trial?.masterId, personName: trial?.name }]);
    setExpensePayee(""); setExpensePersonId(""); setExpenseAmount(0); setError("");
  };
  const addEmployeePayment = () => {
    const employee = employeeCandidates.find((row) => row.id === employeeId);
    if (!employee) return setError("社員を選択してください。");
    if (employeePayments.some((row) => row.staffId === employee.id)) return setError("この社員は追加済みです。一覧の日払い額を変更してください。");
    if (!Number.isFinite(employeeAmount) || employeeAmount < 0 || employeeAmount > Number.MAX_SAFE_INTEGER) return setError("社員の日払い額は0円以上の処理可能な金額で入力してください。");
    setEmployeePayments((rows) => [...rows, { staffId: employee.id, name: employee.name, dailyPayment: employeeAmount }]);
    setEmployeeId(""); setEmployeeAmount(0); setError("");
  };
  const expenseTotal = expenses.reduce((sum, row) => sum + row.amount, 0);
  const regularDailyPayments = castRows.filter((row) => row.kind === "regular").reduce((sum, row) => sum + row.dailyPayment, 0);
  const trialDailyPayments = castRows.filter((row) => row.kind === "trial").reduce((sum, row) => sum + row.dailyPayment, 0);
  const staffDailyPayments = staffWork.reduce((sum, row) => sum + row.dailyPayment, 0);
  const employeeDailyPayments = employeePayments.reduce((sum, row) => sum + row.dailyPayment, 0);
  const driverDailyPayments = driverWork.reduce((sum, row) => sum + row.dailyPayment, 0);
  const fundingContextState = useMemo<{ context?: Omit<CashFundingContext, "openingPersonalDebt"> & { openingPersonalDebt: number | null }; error: string }>(() => {
    if (!pos) return { error: "" };
    if (shop) return current?.day?.cashContext
      ? { context: current.day.cashContext, error: "" }
      : { error: "前営業日の現金情報を確認できません。最新データを読み込んでください。" };
    try {
      const context = cashFundingDraftContext(data.closings, pos.businessDate, cashFloat, initial?.id);
      return { context, error: "" };
    } catch (caught) {
      return { error: caught instanceof Error ? caught.message : "前営業日の現金情報を確認できません。入力を保持しています。最新データを確認してください。" };
    }
  }, [cashFloat, data.closings, initial, pos, shop, current]);
  const cashInputs = pos ? { sales: pos.sales, cashFloat, expenses: expenseTotal, regularDailyPayments, trialDailyPayments, staffDailyPayments, employeeDailyPayments, driverDailyPayments, dispatchCastPayment, dispatchStaffPayment, dispatchFee, actualClosingCash: 0 } : null;
  const fundingInputs = { companyReplenishment, personalReplenishment, companyTransfer };
  const calculatedCash: CashReconciliation | null = cashInputs ? calculateCash(cashInputs) : null;
  let unconfirmedCash = calculatedCash;
  let fundingError = fundingContextState.error;
  const draftContext = fundingContextState.context;
  const effectiveOpeningDebt = draftContext?.openingPersonalDebt ?? openingPersonalDebt;
  const resolvedContext = draftContext && effectiveOpeningDebt !== null
    ? { ...draftContext, openingPersonalDebt: effectiveOpeningDebt } : undefined;
  const enteredFunding = Object.values(fundingInputs).every((value) => value !== null)
    ? fundingInputs as CashFundingInputs : undefined;
  let recommendedRepayment: number | undefined;
  if (cashInputs && calculatedCash && resolvedContext && enteredFunding) {
    try {
      recommendedRepayment = recommendedPersonalRepayment(resolvedContext, enteredFunding, calculatedCash.cashProfit);
      if (personalRepayment !== null) {
        const funding = calculateConfirmedCashFunding(resolvedContext, enteredFunding, personalRepayment, calculatedCash.cashProfit);
        unconfirmedCash = calculateCash({ ...cashInputs, funding });
      }
    } catch (caught) {
      fundingError = caught instanceof Error ? caught.message : "補充・返済額を計算できません。入力を確認してください。";
    }
  }
  if (!fundingError && pos && (!enteredFunding || personalRepayment === null || effectiveOpeningDebt === null)) {
    fundingError = "補充・会社入金・実際の返済額・開始未返済額を確認して入力してください。支払いや残高がない場合も0円を入力してください。";
  }
  const contextDifferences = draftContext && initial?.cash.funding
    ? cashFundingContextDifferences(draftContext, initial.cash.funding) : [];
  const previousCashChanged = current?.day?.previousCashChanged;
  if (previousCashChanged && !contextDifferences.includes("previousClosingCash")) contextDifferences.push("previousClosingCash");
  const contextKey = JSON.stringify({ date: pos?.businessDate, draftContext, recorded: initial?.cash.funding, previousCashChanged });
  useEffect(() => { setConfirmedContextKey(""); }, [contextKey]);
  const contextConfirmed = contextDifferences.length === 0 || confirmedContextKey === contextKey;
  const cashForValidation = unconfirmedCash?.funding ? { ...unconfirmedCash, funding: { ...unconfirmedCash.funding, confirmed: true } } : unconfirmedCash;
  const cashChanged = Boolean(initial && cashForValidation?.funding && (previousCashChanged || !sameCashReconciliation(initial.cash, cashForValidation)));
  const provisionalClosing: DailyClosing | undefined = pos && cashForValidation?.funding ? {
    id: initial?.id || `daily_${pos.businessDate.replaceAll("-", "")}`, businessDate: pos.businessDate,
    status: "submitted", submissionId: pos.submissionId, checksum: pos.checksum, sales: pos.sales,
    customers: pos.customers, nominations: pos.nominations, casts: castRows, staffWork, employeePayments, drivers: driverWork,
    expenses, staffDailyPaymentTotal: staffDailyPayments, dispatchStaffPayment, dispatchCastPayment,
    dispatchFee, liquorDeliveryAmount, cash: cashForValidation, posSnapshot: pos, updatedAt: initial?.updatedAt || "",
  } : undefined;
  let impacts: ReturnType<typeof cashChangeImpacts> = [];
  // 店舗では他の営業日の明細を受信しない。全日次を使う検査は送信時にサーバーで行う。
  if (provisionalClosing && !shop) {
    try {
      impacts = cashChangeImpacts(initial, provisionalClosing, data.closings);
      assertCashLedgerChange(initial, provisionalClosing, data.closings, data.monthStates);
    }
    catch (caught) { fundingError = caught instanceof Error ? caught.message : "後続営業日への影響を確認できません。"; }
  }
  const confirmationKey = JSON.stringify({
    businessDate: pos?.businessDate, checksum: pos?.checksum, cash: unconfirmedCash, fundingError, impacts,
    fundingInputs, personalRepayment, openingPersonalDebt, contextKey, contextConfirmed, cashRevisionReason,
    castRows, staffWork, employeePayments, driverWork, expenses, liquorDeliveryAmount,
  });
  // 金額が同じでも入力が変更された後や、退避から復元した画面では再確認が必要。
  useEffect(() => { setConfirmedCashKey(""); }, [confirmationKey]);
  const cashConfirmed = confirmedCashKey !== "" && confirmedCashKey === confirmationKey;
  const cash = unconfirmedCash?.funding
    ? { ...unconfirmedCash, funding: { ...unconfirmedCash.funding, confirmed: cashConfirmed } }
    : unconfirmedCash;
  const cashInputIssues = fundingError ? [fundingError] : cash?.funding
    ? cashFundingIssues({ ...cash, funding: { ...cash.funding, confirmed: true } })
    : pos ? ["補充・返済の計算前提を確認できません。"] : [];
  const transportConflicts = dailyTransportDraftConflicts(initial, castRows);
  const beautyConflicts = dailyBeautyDraftConflicts(initial, castRows);
  const canConfirmCash = Boolean(transportConflicts.length === 0 && beautyConflicts.length === 0 && cash?.funding && cash.expectedClosingCash >= 0 && cashInputIssues.length === 0
    && contextConfirmed && (!cashChanged || cashRevisionReason.trim()) && !workflowLock && !duplicateMessage);
  const canSubmitCash = canConfirmCash && cashConfirmed;
  const visibleStage = hasCancelledMapping ? "json" : stage === "preview" && !canSubmitCash ? "cash" : stage;
  const driverRows = driverWork;

  // run完了直後のコールバックには登録前のマスタが残り得る。次の描画で最新の
  // マスタと営業日・POS行を照合し、成功した1人のデータだけを追加する。
  const queueTrial = (kind: PendingTrial["kind"], closing: PosClosingV3, result: TrialResult) => {
    if (registrationBusy || workflowLock || duplicateMessage) return;
    setPendingTrial({ ...result, kind, businessDate: closing.businessDate, submissionId: closing.submissionId });
  };
  useEffect(() => {
    if (!pendingTrial || busy || waitingForDay) return;
    setPendingTrial(null);
    const { id, name, rate, businessDate, submissionId, sourceId, startTime, endTime } = pendingTrial;
    const unavailable = `体入登録後に「${name}」の営業日・対象を確認できませんでした。再登録せず、照合または勤務の選択欄を確認してください。`;
    if (!pos || jsonReading || workflowLock || duplicateMessage || pos.businessDate !== businessDate || pos.submissionId !== submissionId) {
      return setError(unavailable);
    }
    if (pendingTrial.kind === "cast") {
      const target = references.find((row) => row.kind === "trial" && row.id === sourceId && row.name === name);
      if (visibleStage !== "json" || !target || !mappingIssue(target) || trialAssignedElsewhere(target, id)
        || !candidates(target).some((row) => row.id === id && trialRateOnDate(row, businessDate) === rate)) {
        return setError(unavailable);
      }
      setMapping((current) => ({ ...current, [target.id]: id }));
      setError("");
    } else {
      if (visibleStage !== "details" || !startTime || !endTime || staffWork.some((row) => row.staffId === id)
        || !staffCandidates.some((row) => row.id === id && row.status === "trial" && row.name === name && trialRateOnDate(row, businessDate) === rate)) {
        return setError(unavailable);
      }
      addStaffWork(id, startTime, endTime, true);
    }
    setConfirmedCashKey("");
  });

  const finishSubmission = () => {
    // 新規作成は親のkeyが"new"のままで再マウントされないため、翌営業日へ入力を残さない。
    resetDailyInputsForDifferentDate();
    setMapping({});
    setAllowInitialSnapshotMapping(false);
    setLookup(null);
    setPos(null);
    setError("");
    setStage("json");
    onFinished(shop);
  };

  const recheckSubmission = async (proof: ShopReceipt) => {
    let confirmed = false;
    await run(async () => {
      await confirmShopReceipt(proof);
      confirmed = true;
    }, `${proof.businessDate}のデータが経理へ送信済みであることを確認しました。`);
    if (confirmed) finishSubmission();
  };

  const submit = async () => {
    if (!pos || !cash || waitingForDay) return;
    if (workflowLock) return setError(workflowLock);
    if (duplicateMessage) return setError(duplicateMessage);
    if (!canSubmitCash) {
      setError(cashInputIssues[0] || "現金の実績・前営業日の前提と変更理由を確認してください。");
      setStage("cash");
      return;
    }
    if (!ensureCurrentReferences()) return;
    // 旧版で保存された再編集データも、手当・控除等を保持したまま商品バック明細だけ最新形式へ揃える。
    const submissionCastRows = restoreDailyCastBackMetadata(pos, castRows);
    const value: DailyClosing = {
      id: initial?.id || `daily_${pos.businessDate.replaceAll("-", "")}`,
      businessDate: pos.businessDate, status: "submitted", submissionId: pos.submissionId, checksum: pos.checksum,
      sales: pos.sales, customers: pos.customers, nominations: pos.nominations, casts: submissionCastRows, staffWork, employeePayments, drivers: driverRows, expenses,
      staffDailyPaymentTotal: staffWork.reduce((sum, row) => sum + row.dailyPayment, 0), dispatchStaffPayment, dispatchCastPayment, dispatchFee,
      liquorDeliveryAmount, cash, ...(cashChanged ? { cashRevisionReason: cashRevisionReason.trim() } : {}), posSnapshot: pos, updatedAt: new Date().toISOString()
    };
    let shopSubmitted = false;
    const saved = await run(async () => {
      if (!shop) return submitClosing(value, user, initial?.updatedAt);
      const { id, businessDate, submissionId, checksum } = value;
      const expectedUpdatedAt = initial?.updatedAt, receipt = secureRandomUUID();
      try {
        await shopRequest("submit", { value, expectedUpdatedAt, receipt });
      } catch (error) {
        if (!(error instanceof ShopSubmissionUnconfirmed)) throw error;
        // 自動再送は行わない。今回の操作と同時に保存された受領情報だけを照合する。
        const proof = { id, businessDate, submissionId, checksum, expectedUpdatedAt, receipt };
        setPendingReceipt(proof);
        await confirmShopReceipt(proof);
      }
      shopSubmitted = true;
    }, `${pos.businessDate}のデータを経理へ送信しました。`);
    // 送信後の一覧再読込が失敗しても、店舗には送信済み明細を残さない。
    if (saved || shopSubmitted) {
      finishSubmission();
    } else if (shop) {
      // 通信失敗時には別端末の再送や状態変更も考慮し、再表示前に権限を再照合する。
      setLookup(null);
    }
  };

  const previewClosing: DailyClosing | undefined = visibleStage === "preview" && pos && cash ? {
    id: initial?.id || "preview", businessDate: pos.businessDate, status: "submitted",
    submissionId: pos.submissionId, checksum: pos.checksum, sales: pos.sales, customers: pos.customers,
    nominations: pos.nominations, casts: castRows, staffWork, employeePayments, drivers: driverRows, expenses,
    staffDailyPaymentTotal: staffWork.reduce((sum, row) => sum + row.dailyPayment, 0),
    dispatchStaffPayment, dispatchCastPayment, dispatchFee, liquorDeliveryAmount, cash,
    ...(cashChanged ? { cashRevisionReason: cashRevisionReason.trim() } : {}),
    posSnapshot: pos, updatedAt: new Date().toISOString(),
  } : undefined;

  if (shop && pos && (waitingForDay || duplicateMessage)) {
    const problem = current?.error || duplicateMessage;
    return <Card title={initial ? `${initial.businessDate} 再編集` : "当日営業データ作成"}>
      {problem ? <>
        <p className="notice warn" role="alert">{problem}</p>
        <div className="actions">
          {pendingReceipt && <button className="button" disabled={busy} onClick={() => void recheckSubmission(pendingReceipt)}>送信結果を再確認</button>}
          <button className="button secondary" disabled={busy} onClick={() => setLookup(null)}>営業日の情報を再取得</button>
          <button className="button secondary" disabled={busy} onClick={() => {
            if (!window.confirm("この営業日の未保存の入力を破棄して終了しますか？")) return;
            resetDailyInputsForDifferentDate();
            setLookup(null); setMapping({}); setAllowInitialSnapshotMapping(false); setPos(null); setError(""); setStage("json");
            onFinished();
          }}>入力を破棄して終了</button>
        </div>
      </> : <p role="status">営業日の情報を確認しています…</p>}
    </Card>;
  }

  return <Card title={initial ? `${initial.businessDate} 再編集` : "当日営業データ作成"} description="POS JSONの照合から現金の補充・返済実績・確認まで順番に入力します。" action={initial ? <button className="button secondary" disabled={busy} onClick={() => { if (window.confirm("保存していない再編集内容を破棄して終了しますか？")) onFinished(); }}>再編集を終了</button> : null}>
    <div className="stepper">{(["json", "details", "cash", "preview"] as Stage[]).map((value, index) => <span key={value} className={visibleStage === value ? "active" : ""}><b>{index + 1}</b>{["JSON取込", "店舗データ", "現金照合", "送信確認"][index]}</span>)}</div>
    {error && <div className="notice error">{error}</div>}
    <DailyTransportDraftRecovery conflicts={transportConflicts} disabled={busy || Boolean(workflowLock)} onRestore={() => {
      if (busy || workflowLock) return;
      setCastRows((rows) => restoreDailyTransportDraftRows(initial, rows));
      setConfirmedCashKey(""); setStage("details"); setError("");
    }} />
    <DailyBeautyDraftRecovery conflicts={beautyConflicts} disabled={busy || Boolean(workflowLock)} onRestore={() => {
      if (busy || workflowLock) return;
      setCastRows((rows) => restoreDailyBeautyDraftRows(initial, rows));
      setConfirmedCashKey(""); setStage("details"); setError("");
    }} />
    {workflowLock && <div className="notice warn"><strong>この営業日は編集できません。</strong><br />{workflowLock}</div>}
    {!shop && duplicateMessage && <div className="notice warn" role="alert"><strong>この営業日の送信済みデータがあります。</strong><p>{duplicateMessage}</p><p>現在の入力は保持していますが、この新規作成画面からは送信できません。</p><a className="text-button" href="#store-sent-data">送信済みデータを確認</a></div>}
    {visibleStage === "json" && <div className="stack section-pad">
      {initial && !initial.posSnapshot && <div className="notice warn">この旧データにはPOS原本が保存されていません。再編集するには、同じ営業日のPOS JSONをもう一度取り込んでください。既存データは送信を完了するまで変更されません。商品との一致を検証できない今回のみの特別原価は、安全のため再入力が必要です。</div>}
      {(initial || pos) && <div className="notice warn">同じ営業日のJSONを再取込しても、入力済みの店舗データと補充・会社入金額・返済実績は保持されます。勤務・指名本数・商品配賦などPOS由来の項目だけを再計算します。現金の一致確認はやり直してください。</div>}
      <Field label="POS営業終了JSON（schemaVersion 3）"><input className="input" type="file" accept=".json,application/json" disabled={busy || jsonReading || Boolean(workflowLock)} onChange={async (event) => {
        const input = event.currentTarget;
        const file = input.files?.[0];
        if (!file) return;
        const sequence = ++jsonImportSequence.current;
        setJsonReading(true);
        try {
          const parsed = await parsePosClosingV3(JSON.parse((await file.text()).replace(/^\uFEFF/, "")));
          if (sequence !== jsonImportSequence.current) return;
          if (initial && parsed.businessDate !== initial.businessDate) throw new Error(`再編集対象は${initial.businessDate}です。同じ営業日のPOS JSONを選択してください。`);
          const existing = duplicateClosingForNewWorkflow(parsed.businessDate, initial, latestClosings.current);
          if (existing) throw new Error(shop ? shopDuplicate : existingClosingSubmissionMessage(existing));
          const previousDate = pos?.businessDate || initial?.businessDate || "";
          if (initial || pos) {
            if (!window.confirm(jsonReimportConfirmation(previousDate, parsed.businessDate))) return;
          }
          // 読み込んだ日が重複・権限外のときは、先に作業していた日の入力を残す。
          const day = shop ? await readShopDay(parsed, initial) : undefined;
          if (sequence !== jsonImportSequence.current) return;
          if (day?.duplicate) throw new Error(shopDuplicate);
          const changedDate = shouldResetDailyInputsForJson(previousDate, parsed.businessDate);
          if (changedDate) resetDailyInputsForDifferentDate();
          else setSpecialCosts((current) => retainMatchingSpecialCosts(pos, parsed, current));
          setConfirmedCashKey("");
          const isSameEditedDay = Boolean(initial && parsed.businessDate === initial.businessDate);
          setAllowInitialSnapshotMapping(isSameEditedDay);
          if (day) {
            setLookup({ workspace, pos: parsed, day });
            if (!initial) setCashFloat(day.data.cashFloat);
          }
          setPos(parsed);
          hydrateMapping(parsed, day?.data.casts);
          setError("");
        } catch (caught) {
          // 読込失敗時は、編集中の営業日データや手入力を破棄しない。
          if (sequence === jsonImportSequence.current) setError(caught instanceof Error ? caught.message : String(caught));
        } finally {
          if (sequence === jsonImportSequence.current) setJsonReading(false);
          input.value = "";
        }
      }} />{jsonReading && <small>JSONを検証しています…</small>}</Field>
      {pos && <><div className="summary-strip"><span><small>営業日</small><strong>{pos.businessDate}</strong></span><span><small>総売上</small><strong>{yen.format(pos.sales.totalSales)}</strong></span><span><small>会計</small><strong>{pos.transactions.length}件</strong></span><span><small>勤務</small><strong>{pos.castWork.length}名</strong></span></div>
        <h3>キャストデータ照合</h3><Table headers={["POS名", "区分", "GMSデータ", "状態"]}>{references.map((source) => {
          const options = candidates(source);
          const selected = mapping[source.id] || "";
          const issue = mappingIssue(source);
          const savedSnapshot = initialSnapshotFor(source);
          const currentOptionExists = options.some((row) => row.id === selected);
          const unavailable = selected !== "dispatch" && selected !== "" && !currentOptionExists && !savedSnapshot;
          const updateMapping = (value: string) => { setMapping((current) => ({ ...current, [source.id]: value })); setStage("json"); setError(""); };
          return <tr key={source.id}>
            <td>{source.name}{hasSameNameTrial(references, source) && <><br /><small>POS ID: {source.id}</small></>}</td>
            <td>{source.kind === "regular" ? "在籍" : source.kind === "trial" ? "体入" : "派遣"}</td>
            <td><select className="input table-input" value={selected} disabled={registrationBusy || Boolean(workflowLock || duplicateMessage)} onChange={(e) => updateMapping(e.target.value)}>
              <option value="">{source.kind === "dispatch" ? "選択" : "一致するデータを選択"}</option>
              {savedSnapshot && !currentOptionExists && <option value={savedSnapshot.masterId}>{savedSnapshot.name}（この日次に保存済み・マスタ削除済み）</option>}
              {unavailable && <option value={selected}>選択済みデータは利用不可（再照合が必要）</option>}
              {options.map((row) => <option key={row.id} value={row.id} disabled={trialAssignedElsewhere(source, row.id)}>
                {row.name}（{row.status === "trial" ? pos.businessDate : row.hiredAt}）{row.status === "trial" && options.length > 1
                  ? ` ${row.legalName} / ${yen.format(trialRateOnDate(row, pos.businessDate))} / ID: ${row.id}` : ""}
              </option>)}
              {canMapAsDispatch(source.kind) && <option value="dispatch">派遣キャストとして処理{source.kind !== "dispatch" && "（マスタ登録不要）"}</option>}
            </select></td>
            <td>{issue ? <><StatusPill tone="danger">{selected ? "再照合が必要" : "未照合"}</StatusPill><br /><small>{issue}</small></>
              : <><StatusPill tone="good">照合済み</StatusPill>{savedSnapshot && !currentOptionExists && <><br /><small>保存済み照合を使用</small></>}</>}</td>
          </tr>;
        })}</Table>
        {!workflowLock && !duplicateMessage && unmatchedTrialTargets.length > 0 && <TrialRegistration
          kind="cast" shop={shop} draftState={trialDrafts?.cast} businessDate={pos.businessDate} data={data} user={user} busy={registrationBusy} run={run}
          targets={unmatchedTrialTargets} onRegistered={(result) => queueTrial("cast", pos, result)} />}
        {missingBottles.length > 0 && <><h3>酒代原価未登録</h3><div className="notice error">マスタ未登録のボトルがあります。{shop ? "経理またはOPに登録を依頼するか、" : "共通フォームへ登録するか、"}今回のみの特別原価を入力してください。同じ商品IDでも会計内の注文1件ごとに個別保存します。</div><Table headers={["会計", "区分", "ボトル", "数量", "販売額", "今回のみの単価原価"]}>{missingBottles.map((bottle) => {
          const current = specialCostValue(specialCosts, bottle);
          return <tr key={bottle.sourceKey}><td>{bottle.transaction.tableLabel || bottle.transaction.transactionId}</td><td>{bottle.item.category === "champagneWine" ? "シャンパン・ワイン" : "キープボトル"}</td><td>{bottle.item.label}</td><td>{bottle.item.quantity}</td><td>{yen.format(bottle.item.price * bottle.item.quantity)}</td><td><MoneyInput value={current ?? 0} onChange={(value) => setSpecialCosts((costs) => ({ ...costs, [bottle.sourceKey]: value }))} /></td></tr>;
        })}</Table></>}
        <button className="button wide-button" disabled={registrationBusy || Boolean(workflowLock) || Boolean(duplicateMessage) || !mappingComplete || !costsComplete} title={workflowLock || duplicateMessage || undefined} onClick={createRows}>照合を確定して店舗データ作成へ</button></>}
    </div>}
    {visibleStage === "details" && pos && !workflowLock && <div className="stack section-pad">
      {unmatchedCastDrafts.length > 0 && <div className="notice error"><strong>引継ぎ保留のキャスト入力があります</strong><p>POSキャストID・名前・区分の一致を確認できなかったため、別人への誤転記を防いで元の入力を保留しています。正しいJSONまたは照合内容を確認してください。</p><Table headers={["キャスト", "本指名売上", "場内延長売上", "美容室", "日払い", "立替", "送迎"]}>{unmatchedCastDrafts.map((row) => <tr key={`${row.posCastId}-${row.name}-${row.kind}`}><td>{row.name}<br /><small>{row.kind === "trial" ? "体入" : "在籍"}</small></td><td>{yen.format(row.honShimeiSales)}</td><td>{yen.format(row.jonaiExtensionSales)}</td><td>{yen.format(row.beautyAllowance)}</td><td>{yen.format(row.dailyPayment)}</td><td>{yen.format(row.advancePayment)}</td><td>{yen.format(row.transportFee)}</td></tr>)}</Table><button className="button danger mini" onClick={() => { if (window.confirm("引継ぎ保留のキャスト入力を破棄しますか？破棄した値は現在の再編集画面へ戻せません。")) { setUnmatchedCastDrafts([]); setError(""); } }}>保留入力を確認済みとして破棄</button></div>}
      {invalidTrialBeautyExpenses.length > 0 && <div className="notice error">体入キャストとの紐付けを確認できない美容室手当経費があります。経費一覧から対象行を削除し、現在の体入キャストを選び直してください。</div>}
      <h3>キャスト出勤・売上・手当控除</h3>
      {castRows.some((row) => row.kind === "trial") && <p className="muted compact-text">体入時給はこの営業日分だけ訂正できます。日払いは自動で変わりません。実際の支払額を確認してください。</p>}
      <Table headers={["キャスト", "勤務", "本指名", "場内", "同伴", "本指名売上", "場内延長売上", "ボトル/ドリンク", "美容室", "日払い", "立替", "送迎"]}>{castRows.map((row) => <tr key={row.posCastId}><td><strong>{row.name}</strong><br /><small>{row.kind === "trial" ? "体入" : "在籍"}</small></td><td>{row.startTime}–{row.endTime}<br />{row.hours}時間
        {row.kind === "trial" && <label><small>体入時給</small><MoneyInput value={row.hourlyRate} min={1} disabled={registrationBusy}
          onChange={(hourlyRate) => updateCast(row.posCastId, { hourlyRate, trialRateCorrected: true })} /></label>}
      </td><td>{row.honShimeiCount}本</td><td>{row.banaiShimeiCount}本</td><td>{row.dohanCount}本</td><td><MoneyInput value={row.honShimeiSales} step={10} onChange={(value) => updateCast(row.posCastId, { honShimeiSales: value })} /></td><td><MoneyInput value={row.jonaiExtensionSales} step={10} onChange={(value) => updateCast(row.posCastId, { jonaiExtensionSales: value })} /></td><td><CastProductSummary row={row} pos={pos} /></td><td>{row.beautyAllowance > 0 && <>{yen.format(row.beautyAllowance)}<br /><small>旧日次入力を保持</small><br /></>}<small>{row.kind === "trial" ? "当日経費で登録" : "美容室手当画面で登録・編集"}</small></td><td><MoneyInput value={row.dailyPayment} onChange={(value) => updateCast(row.posCastId, { dailyPayment: value })} /></td><td><MoneyInput value={row.advancePayment} onChange={(value) => updateCast(row.posCastId, { advancePayment: value })} /></td><td>{yen.format(row.transportFee)}<br /><small>送迎画面で登録・編集</small></td></tr>)}</Table>
      <h3>スタッフ勤務・日払い</h3>
      {!shop && <p className="muted compact-text">登録時時給は店舗入力時の保存値です。在籍スタッフの未確定月（2026年9月以降）は月度時給で給与計算します。</p>}
      <div className="grid form-row">
        <Field label="スタッフ"><select className="input" value={staffId} onChange={(e) => setStaffId(e.target.value)}>
          <option value="">選択</option>
          {staffCandidates.map((row) => <option key={row.id} value={row.id}>
            {row.name}（{row.status === "trial" ? "体入" : "在籍"}）{row.status === "trial" && staffCandidates.some((other) => other.id !== row.id && other.name === row.name && other.status === "trial")
              ? ` ${yen.format(trialRateOnDate(row, pos.businessDate))} / ID: ${row.id}` : ""}
          </option>)}
        </select></Field>
        <Field label="出勤"><input className="input" type="time" value={staffStart} onChange={(e) => setStaffStart(e.target.value)} /></Field>
        <Field label="退勤"><input className="input" type="time" value={staffEnd} onChange={(e) => setStaffEnd(e.target.value)} /></Field>
        <button className="button compact" disabled={registrationBusy} onClick={addStaff}>追加</button>
      </div>
      <Table headers={["スタッフ", "区分", "出勤", "退勤", "勤務", shop ? "体入時給" : "登録時時給", "日払い", "操作"]}>{staffWork.map((row) => <tr key={row.staffId}>
        <td>{row.name}</td><td>{row.kind === "trial" ? "体入" : "在籍"}</td><td>{row.startTime}</td><td>{row.endTime}</td><td>{row.hours}時間</td>
        <td>{row.kind === "trial" ? <label><small>体入時給</small><MoneyInput value={row.hourlyRate} min={1} disabled={registrationBusy}
          onChange={(hourlyRate) => updateStaff(row, { hourlyRate })} /></label> : shop ? "—" : yen.format(row.hourlyRate)}</td>
        <td><MoneyInput value={row.dailyPayment} disabled={registrationBusy} onChange={(dailyPayment) => updateStaff(row, { dailyPayment })} />
          {row.kind === "trial" && <small>{initial?.staffWork.some((recorded) => recorded.staffId === row.staffId)
            ? "保存済みの日払い額を保持（時給給与との差額は月次精算）" : "時給訂正後は実際の日払い額を確認してください。"}</small>}</td>
        <td><button className="button danger mini" disabled={registrationBusy} onClick={() => {
          setStaffWork((rows) => rows.filter((item) => item.staffId !== row.staffId));
          setEditedTrialStaff((ids) => ids.filter((id) => id !== row.staffId));
        }}>削除</button></td>
      </tr>)}</Table>
      {!duplicateMessage && <TrialRegistration kind="staff" shop={shop} draftState={trialDrafts?.staff} businessDate={pos.businessDate} data={data} user={user}
        busy={registrationBusy} run={run} onRegistered={(result) => queueTrial("staff", pos, result)} />}
      <h3>社員日払い</h3>
      <div className="grid form-row"><Field label="社員"><select className="input" value={employeeId} onChange={(event) => setEmployeeId(event.target.value)}><option value="">選択</option>{employeeCandidates.filter((employee) => !employeePayments.some((row) => row.staffId === employee.id)).map((employee) => <option key={employee.id} value={employee.id}>{employee.name}</option>)}</select></Field><Field label="社員日払い額"><MoneyInput value={employeeAmount} onChange={setEmployeeAmount} /></Field><button className="button compact" disabled={busy} onClick={addEmployeePayment}>社員日払いを追加</button></div>
      <Table headers={["社員", "日払い", "操作"]}>{employeePayments.map((row) => <tr key={row.staffId}><td>{row.name}</td><td><MoneyInput value={row.dailyPayment} onChange={(value) => setEmployeePayments((rows) => rows.map((item) => item.staffId === row.staffId ? { ...item, dailyPayment: value } : item))} /></td><td><button className="button danger mini" onClick={() => setEmployeePayments((rows) => rows.filter((item) => item.staffId !== row.staffId))}>削除</button></td></tr>)}</Table>
      <div className="right-total">社員日払い合計 <strong>{yen.format(employeeDailyPayments)}</strong></div>
      <h3>送迎ドライバー・日払い</h3>
      <div className="check-grid">{data.drivers.filter((row) => activeOnBusinessDate(row.hiredAt, row.departedAt)).map((row) => {
        const selected = driverWork.some((item) => item.driverId === row.id);
        return <label className="select-card" key={row.id}>
          <input type="checkbox" checked={selected} onChange={(e) => setDriverWork(e.target.checked
            ? [...driverWork.filter((item) => item.driverId !== row.id), { driverId: row.id, name: row.name, dailyRate: shop ? 0 : row.dailyRate, dailyPayment: 0 }]
            : driverWork.filter((item) => item.driverId !== row.id))} />
          <span>{row.name}{!shop && <small>日給 {yen.format(row.dailyRate)}</small>}</span>
        </label>;
      })}</div>
      <Table headers={shop ? ["ドライバー", "日払い", "操作"] : ["ドライバー", "日給", "日払い", "操作"]}>{driverWork.map((row) =>
        <tr key={row.driverId}><td>{row.name}</td>{!shop && <td>{yen.format(row.dailyRate)}</td>}
          <td><MoneyInput value={row.dailyPayment} onChange={(value) => setDriverWork((rows) => rows.map((item) => item.driverId === row.driverId ? { ...item, dailyPayment: value } : item))} /></td>
          <td><button className="button danger mini" onClick={() => setDriverWork((rows) => rows.filter((item) => item.driverId !== row.driverId))}>削除</button></td>
        </tr>)}</Table>
      <h3>当日経費</h3><div className="grid form-row expense-row"><Field label="勘定科目"><select className="input" value={expenseCategory} onChange={(e) => { setExpenseCategory(e.target.value as ExpenseCategory); setExpensePayee(""); setExpensePersonId(""); }}>{Object.entries(expenseLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field>{expenseCategory === "beautyTrial" ? <Field label="対象の体入キャスト"><select className="input" value={expensePersonId} onChange={(e) => setExpensePersonId(e.target.value)}><option value="">選択</option>{castRows.filter((row) => row.kind === "trial").map((row) => <option key={row.posCastId} value={row.posCastId}>{row.name}</option>)}</select></Field> : <Field label="支払先"><input className="input" value={expensePayee} onChange={(e) => setExpensePayee(e.target.value)} /></Field>}<Field label="金額"><MoneyInput value={expenseAmount} onChange={setExpenseAmount} /></Field><button className="button compact" onClick={addExpense}>追加</button></div><Table headers={["勘定科目", "支払先", "金額", "操作"]}>{expenses.map((row) => <tr key={row.id}><td>{expenseLabels[row.category]}</td><td>{row.payee}</td><td>{yen.format(row.amount)}</td><td><button className="button danger mini" onClick={() => setExpenses((rows) => rows.filter((item) => item.id !== row.id))}>削除</button></td></tr>)}</Table><div className="right-total">経費総計 <strong>{yen.format(expenseTotal)}</strong></div>
      <h3>派遣・納品書</h3><div className="grid four"><Field label="派遣スタッフ支払"><MoneyInput value={dispatchStaffPayment} onChange={setDispatchStaffPayment} /></Field><Field label="派遣キャスト支払"><MoneyInput value={dispatchCastPayment} onChange={setDispatchCastPayment} /></Field><Field label="派遣手数料"><MoneyInput value={dispatchFee} onChange={setDispatchFee} /></Field><Field label="酒代納品書分"><MoneyInput value={liquorDeliveryAmount} onChange={setLiquorDeliveryAmount} /></Field></div>
      <div className="actions spread"><button className="button secondary" disabled={registrationBusy} onClick={() => { setError(""); setStage("json"); }}>入力を保持してキャスト照合へ戻る</button><button className="button" disabled={registrationBusy || Boolean(duplicateMessage)} title={duplicateMessage || undefined} onClick={() => { if (duplicateMessage) return setError(duplicateMessage); if (!ensureCurrentReferences()) return; setCastRows((rows) => rows.map((row) => ({ ...row, honShimeiSales: floorTen(row.honShimeiSales), jonaiExtensionSales: floorTen(row.jonaiExtensionSales), dailyPayment: row.kind === "trial" ? floorYen(row.dailyPayment) : row.dailyPayment }))); setError(""); setStage("cash"); }}>店舗データを確認して現金照合へ</button></div>
    </div>}
    {visibleStage === "cash" && pos && cash && <div className="stack section-pad">
      <h3>当日現金照合</h3>
      <div className="grid metrics"><Metric label="現金売上" value={cash.cashSales} /><Metric label="カード売上" value={cash.cardSales} /><Metric label="当日合計売上" value={cash.totalSales} /><Metric label="設定つり銭" value={cash.cashFloat} /></div>
      <h3>開店前の現金補充・個人立替</h3>
      <div className="notice">会社補充・個人立替・会社入金・個人への返済は現金移動です。売上・経費・利益には含めません。</div>
      {[previousCompanyDraft, previousPersonalDraft, previousTransferDraft].some((value) => value !== undefined) && <div className="notice warn"><strong>以前の画面で退避した入力が残っています。</strong><p>実際に入力した金額か自動初期値かを判別できないため、自動では適用していません。当時の記録を確認してください。</p><Table headers={["項目", "退避されていた金額"]}>{[["会社補充", previousCompanyDraft], ["個人補充", previousPersonalDraft], ["会社入金", previousTransferDraft]].map(([label, amount]) => <tr key={String(label)}><td>{label}</td><td>{typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0 ? yen.format(amount) : "未入力"}</td></tr>)}</Table><button className="button secondary mini" disabled={busy} onClick={() => {
        if (typeof previousCompanyDraft === "number" && Number.isSafeInteger(previousCompanyDraft) && previousCompanyDraft >= 0) setCompanyReplenishment(previousCompanyDraft);
        if (typeof previousPersonalDraft === "number" && Number.isSafeInteger(previousPersonalDraft) && previousPersonalDraft >= 0) setPersonalReplenishment(previousPersonalDraft);
        if (typeof previousTransferDraft === "number" && Number.isSafeInteger(previousTransferDraft) && previousTransferDraft >= 0) setCompanyTransfer(previousTransferDraft);
        setPreviousCompanyDraft(undefined); setPreviousPersonalDraft(undefined); setPreviousTransferDraft(undefined);
      }}>退避金額を実績と確認して適用</button></div>}
      {draftContext && <div className="summary-strip"><span><small>前営業日</small><strong>{draftContext.previousBusinessDate || "記録なし"}</strong></span><span><small>開店前の不足額</small><strong>{yen.format(draftContext.openingShortfall)}</strong></span><span><small>前営業日からの個人立替未返済</small><strong>{draftContext.openingPersonalDebt === null ? "実績入力が必要" : yen.format(draftContext.openingPersonalDebt)}</strong></span></div>}
      {draftContext?.openingPersonalDebt === null && <Field label="営業開始時の個人未返済額"><CashAmountInput value={openingPersonalDebt} onChange={setOpeningPersonalDebt} /><small>過去の不足額からは推定しません。当時の記録を確認し、未返済がなければ0円を入力してください。</small></Field>}
      {contextDifferences.length > 0 && <div className="notice warn"><strong>{previousCashChanged ? "前営業日の現金残額が変更されています。" : "前営業日の前提が保存時から変わっています。"}返済実績は変更していません。</strong><CashContextTable shop={shop} before={initial?.cash.funding} after={draftContext} /><label className="check-row"><input type="checkbox" checked={contextConfirmed} disabled={busy} onChange={(event) => setConfirmedContextKey(event.target.checked ? contextKey : "")} />保存時と最新の前提の差分を確認しました</label></div>}
      <div className="grid form-row">
        <Field label="開店前の会社補充（返済不要）"><CashAmountInput value={companyReplenishment} onChange={setCompanyReplenishment} /></Field>
        <Field label="開店前の個人立替補充"><CashAmountInput value={personalReplenishment} onChange={setPersonalReplenishment} /></Field>
        <Field label="会社入金（個人返済の原資）"><CashAmountInput value={companyTransfer} onChange={setCompanyTransfer} /></Field>
        <Field label="実際に個人へ返済した金額"><CashAmountInput value={personalRepayment} onChange={setPersonalRepayment} /></Field>
      </div>
      <div className="actions"><span>推奨返済額：{recommendedRepayment === undefined ? "必要な金額を入力してください" : yen.format(recommendedRepayment)}</span><button className="button secondary mini" disabled={busy || recommendedRepayment === undefined} onClick={() => { if (recommendedRepayment !== undefined) setPersonalRepayment(recommendedRepayment); }}>推奨返済額を入力</button></div>
      <small>推奨額は自動反映しません。特に過去分は、当時実際に返済した金額を確認して入力してください。開店前の会社補充と個人立替補充の合計は不足額に合わせてください。</small>
      {cashInputIssues.length > 0 && <div className="notice error" role="alert">{cashInputIssues.map((issue, index) => <div key={index}>{issue}</div>)}<small>入力済みのデータは保持されています。確認が完了するまで送信できません。</small></div>}
      <Table headers={["計算項目", "金額"]}>
        <tr><td>経費総計</td><td>{yen.format(expenseTotal)}</td></tr>
        <tr><td>在籍キャスト日払い</td><td>{yen.format(regularDailyPayments)}</td></tr>
        <tr><td>体入キャスト即日支払い</td><td>{yen.format(trialDailyPayments)}</td></tr>
        <tr><td>スタッフ日払い</td><td>{yen.format(staffDailyPayments)}</td></tr>
        <tr><td>社員日払い</td><td>{yen.format(employeeDailyPayments)}</td></tr>
        <tr><td>送迎ドライバー日払い</td><td>{yen.format(driverDailyPayments)}</td></tr>
        <tr><td>派遣キャスト支払い</td><td>{yen.format(dispatchCastPayment)}</td></tr>
        <tr><td>派遣スタッフ支払い</td><td>{yen.format(dispatchStaffPayment)}</td></tr>
        <tr><td>派遣手数料</td><td>{yen.format(dispatchFee)}</td></tr>
        <tr className="total-row"><td>経費・日払い・派遣支払い・手数料 合計</td><td>{yen.format(cash.expenseAndPaymentTotal)}</td></tr>
        <tr><td>現金売上＋設定つり銭</td><td>{yen.format(cash.cashSales + cash.cashFloat)}</td></tr>
        <tr><td>営業による現金利益（補充・返済を含まない）</td><td>{yen.format(cash.cashProfit)}</td></tr>
        <tr><td>会社入金（個人返済の原資）</td><td>{companyTransfer === null ? "未入力" : yen.format(companyTransfer)}</td></tr>
        <tr><td>個人への返済実績</td><td>{cash.funding ? yen.format(cash.funding.personalRepayment) : "未入力"}</td></tr>
        <tr><td>翌営業日へ繰り越す個人立替未返済額</td><td>{cash.funding ? yen.format(cash.funding.closingPersonalDebt) : "確認不可"}</td></tr>
        <tr className="total-row"><td><strong>営業終了時点の計算上現金残額（返済後）</strong></td><td><strong>{yen.format(cash.expectedClosingCash)}</strong></td></tr>
        <tr><td>{cash.expectedClosingCash < cash.cashFloat ? "現金マイナス（設定つり銭までの不足額）" : "返済後の現金余剰"}</td><td>{yen.format(Math.abs(cash.expectedClosingCash - cash.cashFloat))}</td></tr>
      </Table>
      {initial && <><h3>保存済みの現金記録との比較</h3><Table headers={["項目", "保存時", "今回の入力結果"]}><tr><td>計算上現金残額</td><td>{yen.format(initial.cash.expectedClosingCash)}</td><td>{cash.funding ? yen.format(cash.expectedClosingCash) : "入力完了後に表示"}</td></tr><tr><td>記録した現金・照合差額</td><td>{yen.format(initial.cash.actualClosingCash)} / {yen.format(initial.cash.difference)}</td><td>過去の記録は改訂履歴として保持します</td></tr><tr><td>個人返済実績</td><td>{initial.cash.funding ? yen.format(initial.cash.funding.personalRepayment) : "未入力"}</td><td>{personalRepayment === null ? "未入力" : yen.format(personalRepayment)}</td></tr></Table></>}
      {cashChanged && <Field label="現金記録の追加・変更理由（必須）"><textarea className="input" maxLength={500} value={cashRevisionReason} onChange={(event) => setCashRevisionReason(event.target.value)} placeholder="当時の記録の確認内容や変更理由を入力" /></Field>}
      {impacts.length > 0 && <div className="notice warn"><strong>保存後に確認が必要となる後続営業日</strong><p>下記の日次の実績は自動で変更しません。確定済み月は先に確定解除が必要です。</p><Table headers={["営業日", "状態", "確認内容・前提差分"]}>{impacts.map((impact) => {
        const row = data.closings.find((day) => day.id === impact.id);
        let latest: ReturnType<typeof cashFundingDraftContext> | undefined;
        try { if (row && provisionalClosing) latest = cashFundingDraftContext([...data.closings.filter((day) => day.id !== provisionalClosing.id), provisionalClosing], row.businessDate, row.cash.cashFloat, row.id); } catch { /* 診断理由はissuesに表示し、不明な前提を推定しない。 */ }
        return <tr key={impact.id}><td>{impact.businessDate}</td><td>{closingLabels[impact.status]}</td><td className="wrap-cell">{impact.issues.map((issue) => <div key={issue}>{issue}</div>)}<CashContextTable before={row?.cash.funding} after={latest} /></td></tr>;
      })}</Table></div>}
      <label className="check-row"><input type="checkbox" checked={cashConfirmed} disabled={busy || !canConfirmCash} onChange={(event) => { setConfirmedCashKey(event.target.checked && canConfirmCash ? confirmationKey : ""); setError(""); }} />{initial ? "入力した補充・返済実績と当時の記録、前営業日の前提、現金残額を確認しました" : "実際の現金と計算上残額が一致していることを確認しました（個人への返済額も確認済み）"}</label>
      {!cashConfirmed && <div className="notice warn">現金の一致確認が必要です。入力・前提の変更や画面の再読込・復元後は、もう一度確認してください。</div>}
      <div className="actions spread"><button className="button secondary" onClick={() => setStage("details")}>店舗データへ戻る</button><button className="button" disabled={busy || !canSubmitCash} onClick={() => { if (canSubmitCash) setStage("preview"); }}>現金照合内容を確認して送信確認へ</button></div>
    </div>}
    {previewClosing && <div className="stack section-pad"><DailyPreview closing={previewClosing} shop={shop} allowancePreview={projectDailyWorkAllowances(data, previewClosing)} /><div className="actions spread"><button className="button secondary" onClick={() => setStage("cash")}>現金照合へ戻る</button><button className="button submit-button" disabled={busy || !canSubmitCash} onClick={() => void submit()}>{busy ? "送信中…" : shop && initial ? "確認済み・経理へ再送" : "確認済み・経理へ送信"}</button></div></div>}
  </Card>;
}

function CashAmountInput({ value, onChange }: { value: number | null; onChange: (value: number | null) => void }) {
  return <input className="input money-input" type="number" min={0} step={1} value={value ?? ""} placeholder="未入力" onChange={(event) => {
    if (event.target.value === "") return onChange(null);
    const next = Number(event.target.value);
    if (Number.isSafeInteger(next) && next >= 0) onChange(next);
  }} />;
}

function CashContextTable({ before, after, shop }: { shop?: boolean; before?: Partial<CashFundingContext>; after?: Omit<CashFundingContext, "openingPersonalDebt"> & { openingPersonalDebt: number | null } }) {
  const labels: Array<[keyof CashFundingContext, string]> = [["previousBusinessDate", "前営業日"], ["previousClosingCash", "前営業日の現金残額"], ["openingShortfall", "開店前の不足額"], ["openingPersonalDebt", "開始時の個人未返済額"]];
  const display = (value: string | number | null | undefined) => typeof value === "number" ? yen.format(value) : value || "未確認";
  return <Table headers={["前提", "保存時", "最新"]}>{labels.filter(([key]) => !shop || key !== "previousClosingCash").map(([key, label]) => <tr key={key}><td>{label}</td><td>{display(before?.[key])}</td><td>{display(after?.[key])}</td></tr>)}</Table>;
}

export function DailyPreview({ closing, allowancePreview, shop = false }: {
  shop?: boolean;
  closing: DailyClosing;
  allowancePreview?: ReturnType<typeof projectDailyWorkAllowances>;
}) {
  // 保存済み日次や下書きを変えず、美容室・送迎の表示額だけを差し替える。
  const castAllowances = closing.casts.map((row, index) => {
    if (!allowancePreview) return { beautyAllowance: row.beautyAllowance, transportFee: row.transportFee };
    const projected = allowancePreview.casts.find((item) => item.index === index && item.posCastId === row.posCastId);
    return projected || { beautyAllowance: null, transportFee: null };
  });
  const allowanceAmount = (amount: number | null) => amount === null ? "要確認" : yen.format(amount);
  const expenseTotal = closing.expenses.reduce((sum, row) => sum + row.amount, 0);
  const castTotals = closing.casts.reduce((total, row, index) => ({
    honShimeiCount: total.honShimeiCount + row.honShimeiCount,
    banaiShimeiCount: total.banaiShimeiCount + row.banaiShimeiCount,
    dohanCount: total.dohanCount + row.dohanCount,
    honShimeiSales: total.honShimeiSales + row.honShimeiSales,
    jonaiExtensionSales: total.jonaiExtensionSales + row.jonaiExtensionSales,
    beautyCount: total.beautyCount + ((castAllowances[index].beautyAllowance ?? 0) > 0 ? 1 : 0),
  }), { honShimeiCount: 0, banaiShimeiCount: 0, dohanCount: 0, honShimeiSales: 0, jonaiExtensionSales: 0, beautyCount: 0 });
  const drinkTotals = summarizePreviewDrinks(closing.casts, closing.posSnapshot);
  return <div className="preview-sheet">
    <header><div><p className="eyebrow">営業日次データ</p><h2>{closing.businessDate}</h2></div><StatusPill tone={closing.status === "approved" ? "good" : "warn"}>{closingLabels[closing.status]}</StatusPill></header>
    <div className="grid metrics"><Metric label="総売上" value={closing.sales.totalSales} /><Metric label="現金売上" value={closing.sales.cashSales} /><Metric label="カード売上" value={closing.sales.cardSales} /><Metric label="経費総計" value={expenseTotal} /></div>
    <h3>キャスト</h3>
    {allowancePreview && <p className="muted compact-text">美容室手当・キャスト送迎代は最新の登録内容を表示しています。</p>}
    {Boolean(allowancePreview?.issues.length) && <div className="notice warn" role="alert"><strong>美容室手当・送迎代の要確認事項</strong>{allowancePreview!.issues.map((issue, index) => <div key={index}>{issue}</div>)}</div>}
    <Table headers={["名前", "勤務", "本指名", "場内指名", "同伴", "本指名売上", "場内延長売上", "ボトルバック", "ドリンクバック", "美容室", "日払い", "立替", "送迎"]}>{[...closing.casts.map((row, index) => <tr key={row.posCastId}>
      <td>{row.name}<br /><small>{row.kind === "trial" ? "体入" : "在籍"}</small></td>
      <td>{row.startTime}–{row.endTime}<br />{row.hours}時間</td>
      <td>{row.honShimeiCount}本</td>
      <td>{row.banaiShimeiCount}本</td>
      <td>{row.dohanCount}本</td>
      <td>{yen.format(row.honShimeiSales)}</td>
      <td>{yen.format(row.jonaiExtensionSales)}</td>
      <td className="wrap-cell preview-product-cell"><PreviewBottleBackDetails row={row} /></td>
      <td className="wrap-cell preview-product-cell"><PreviewDrinkBackDetails row={row} pos={closing.posSnapshot} /></td>
      <td>{allowanceAmount(castAllowances[index].beautyAllowance)}</td>
      <td>{yen.format(row.dailyPayment)}</td>
      <td>{yen.format(row.advancePayment)}</td>
      <td>{allowanceAmount(castAllowances[index].transportFee)}</td>
    </tr>), <tr key="cast-totals" className="total-row">
      <td colSpan={2}><strong>合計</strong></td>
      <td>{castTotals.honShimeiCount}本</td>
      <td>{castTotals.banaiShimeiCount}本</td>
      <td>{castTotals.dohanCount}本</td>
      <td>{yen.format(castTotals.honShimeiSales)}</td>
      <td>{yen.format(castTotals.jonaiExtensionSales)}</td>
      <td>—</td>
      <td className="wrap-cell preview-product-cell">
        <div className="preview-product-list">
          {drinkTotals.drinks.map((drink) => <div key={drink.unitPrice}>{yen.format(drink.unitPrice)}　{drink.quantity}杯</div>)}
          {drinkTotals.unpricedQuantity > 0 && <div>単価不明　{drinkTotals.unpricedQuantity}杯</div>}
          <strong>合計杯数 {drinkTotals.hasUnknownQuantity ? "確認不可" : `${drinkTotals.quantity}杯`}</strong>
          <small>キャスト欄の延べ杯数{drinkTotals.hasUnknownQuantity ? "（杯数不明の旧データあり）" : ""}</small>
        </div>
      </td>
      <td>{castAllowances.some((row) => row.beautyAllowance === null) ? "要確認" : `${castTotals.beautyCount}人`}</td>
      <td>—</td><td>—</td><td>—</td>
    </tr>]}</Table>
    <h3>スタッフ</h3>
    {!shop && <p className="muted compact-text">登録時時給は店舗入力時の保存値です。在籍スタッフの未確定月（2026年9月以降）は月度時給で給与計算します。</p>}
    <Table headers={["名前", "区分", "出勤", "退勤", "勤務時間", shop ? "体入時給" : "登録時時給", "日払い"]}>{closing.staffWork.map((row) => <tr key={row.staffId}><td>{row.name}</td><td>{row.kind === "trial" ? "体入" : "在籍"}</td><td>{row.startTime}</td><td>{row.endTime}</td><td>{row.hours}時間</td><td>{shop && row.kind !== "trial" ? "—" : yen.format(row.hourlyRate)}</td><td>{yen.format(row.dailyPayment)}</td></tr>)}</Table>
    <h3>社員日払い</h3>
    <Table headers={["社員", "営業日", "日払い"]}>{(closing.employeePayments || []).map((row) => <tr key={row.staffId}><td>{row.name}</td><td>{closing.businessDate}</td><td>{yen.format(row.dailyPayment)}</td></tr>)}</Table>
    <div className="right-total">社員日払い合計 <strong>{yen.format((closing.employeePayments || []).reduce((sum, row) => sum + row.dailyPayment, 0))}</strong></div>
    <h3>送迎ドライバー</h3>
    <Table headers={shop ? ["名前", "日払い"] : ["名前", "日給", "日払い"]}>{closing.drivers.map((row) => <tr key={row.driverId}><td>{row.name}</td>{!shop && <td>{yen.format(row.dailyRate)}</td>}<td>{yen.format(row.dailyPayment)}</td></tr>)}</Table>
    <h3>経費・派遣支払・納品書</h3>
    <Table headers={["区分", "支払先・内容", "金額"]}>{[
      ...closing.expenses.map((row) => <tr key={row.id}><td>{expenseLabels[row.category]}</td><td>{row.payee}</td><td>{yen.format(row.amount)}</td></tr>),
      <tr key="dispatch-cast"><td>派遣キャスト支払</td><td>—</td><td>{yen.format(closing.dispatchCastPayment)}</td></tr>,
      <tr key="dispatch-staff"><td>派遣スタッフ支払</td><td>—</td><td>{yen.format(closing.dispatchStaffPayment)}</td></tr>,
      <tr key="dispatch-fee"><td>派遣手数料</td><td>—</td><td>{yen.format(closing.dispatchFee)}</td></tr>,
      <tr key="liquor-delivery"><td>酒代納品書分</td><td>当日現金からの控除対象外</td><td>{yen.format(closing.liquorDeliveryAmount)}</td></tr>,
    ]}</Table>
    <h3>現金照合</h3>
    <div className="summary-strip"><span><small>支払合計</small><strong>{yen.format(closing.cash.expenseAndPaymentTotal)}</strong></span><span><small>計算上残額</small><strong>{yen.format(closing.cash.expectedClosingCash)}</strong></span><span><small>現金確認</small><strong>{closing.cash.funding?.confirmed ? "現金確認済み" : "補充・返済実績の入力が必要"}</strong></span><span><small>保存済み現金記録・差額</small><strong>{yen.format(closing.cash.actualClosingCash)} / {yen.format(closing.cash.difference)}</strong></span></div>
    {closing.cashRevisionReason && <p>現金記録の追加・変更理由：{closing.cashRevisionReason}</p>}
    {closing.cash.funding && <><p>補充・会社入金・個人への返済は現金移動であり、利益には含めません。</p><Table headers={["補充・返済の内訳", "金額"]}>
      <tr><td>前営業日からの個人立替未返済</td><td>{yen.format(closing.cash.funding.openingPersonalDebt)}</td></tr>
      <tr><td>開店前の不足額</td><td>{yen.format(closing.cash.funding.openingShortfall)}</td></tr>
      <tr><td>開店前の会社補充（返済不要）</td><td>{yen.format(closing.cash.funding.companyReplenishment)}</td></tr>
      <tr><td>開店前の個人立替補充</td><td>{yen.format(closing.cash.funding.personalReplenishment)}</td></tr>
      <tr><td>会社入金（個人返済の原資）</td><td>{yen.format(closing.cash.funding.companyTransfer)}</td></tr>
      <tr><td>個人への返済額</td><td>{yen.format(closing.cash.funding.personalRepayment)}</td></tr>
      <tr className="total-row"><td>翌営業日へ繰り越す個人立替未返済額</td><td>{yen.format(closing.cash.funding.closingPersonalDebt)}</td></tr>
      <tr><td>営業による現金利益（補充・返済を含まない）</td><td>{yen.format(closing.cash.cashProfit)}</td></tr>
      <tr><td>{closing.cash.expectedClosingCash < closing.cash.cashFloat ? "現金マイナス（設定つり銭までの不足額）" : "返済後の現金余剰"}</td><td>{yen.format(Math.abs(closing.cash.expectedClosingCash - closing.cash.cashFloat))}</td></tr>
    </Table></>}
  </div>;
}

function PreviewBottleBackDetails({ row }: { row: DailyCast }) {
  if (!row.bottles.length) return <>—</>;
  return <div className="preview-product-list">{row.bottles.map((bottle, index) => {
    const rate = bottle.kind === "champagneWine" ? 25 : 15;
    const backAmount = typeof bottle.backAmount === "number" && Number.isFinite(bottle.backAmount)
      ? yen.format(bottle.backAmount)
      : "旧データのため確認不可";
    return <div className="preview-product-item" key={`${bottle.sourceKey || bottle.itemId}-${index}`}>
      <strong>{bottle.name} ×{bottle.quantity}本</strong>
      <small>{bottle.kind === "champagneWine" ? "シャンパン・ワイン" : "キープボトル"}{bottle.specialCost ? "（特別原価）" : ""}</small>
      <small>金額（配賦後） {yen.format(bottle.salesAmount)}</small>
      <small>酒代原価（配賦後） {yen.format(bottle.costAmount)}</small>
      <small>バック率 {rate}% / バック金額 {backAmount}</small>
    </div>;
  })}</div>;
}

/** キャスト欄の表示を合算する。旧配賦額から販売単価や不明な杯数を推測しない。 */
function summarizePreviewDrinks(rows: DailyCast[], pos?: PosClosingV3) {
  const grouped = new Map<number, { unitPrice: number; quantity: number }>();
  let quantity = 0;
  let unpricedQuantity = 0;
  let hasUnknownQuantity = false;
  rows.forEach((row) => {
    const hasPosDetails = Boolean(pos?.transactions.some((transaction) => transaction.items.some((item) =>
      item.category === "castDrink" && item.backTargetCastIds.includes(row.posCastId))));
    if (hasPosDetails) {
      summarizeCastDrinksByPrice(row, pos).forEach((drink) => {
        const current = grouped.get(drink.unitPrice) || { unitPrice: drink.unitPrice, quantity: 0 };
        current.quantity += drink.quantity;
        grouped.set(drink.unitPrice, current);
        quantity += drink.quantity;
      });
    } else {
      const storedQuantity = (row.drinkAllocations || []).reduce((sum, drink) => sum + drink.quantity, 0);
      quantity += storedQuantity;
      unpricedQuantity += storedQuantity;
      if (row.drinkSales > 0 && storedQuantity === 0) hasUnknownQuantity = true;
    }
  });
  return { drinks: [...grouped.values()].sort((a, b) => a.unitPrice - b.unitPrice), quantity, unpricedQuantity, hasUnknownQuantity };
}

function PreviewDrinkBackDetails({ row, pos }: { row: DailyCast; pos?: PosClosingV3 }) {
  const { drinks, quantity } = summarizePreviewDrinks([row], pos);
  if (drinks.length > 0) return <div className="preview-product-list">{drinks.map((drink) => <div className="preview-product-item" key={`drink-price-${drink.unitPrice}`}>
    <strong>{yen.format(drink.unitPrice)}　{drink.quantity}杯</strong>
  </div>)}</div>;
  return row.drinkSales > 0 || quantity > 0
    ? <>合計（配賦後） {yen.format(row.drinkSales)}<br /><small>{quantity > 0 ? `${quantity}杯 / ` : ""}旧データのため単価確認不可</small></>
    : <>—</>;
}

function Metric({ label, value }: { label: string; value: number }) { return <div className="metric-card"><small>{label}</small><strong>{yen.format(value)}</strong></div>; }

export function CastProductSummary({ row, pos }: { row: DailyCast; pos?: PosClosingV3 }) {
  const bottleQuantity = row.bottles.reduce((sum, bottle) => sum + bottle.quantity, 0);
  const drinkSummaries = summarizeCastDrinksByPrice(row, pos);
  const drinkQuantity = drinkSummaries.length > 0
    ? drinkSummaries.reduce((sum, drink) => sum + drink.quantity, 0)
    : undefined;
  const hasDetails = row.bottles.length > 0 || drinkSummaries.length > 0 || row.drinkSales > 0;
  return <>
    <span>ボトル {bottleQuantity}本 / ドリンク {drinkQuantity === undefined ? "—" : `${drinkQuantity}杯`}</span><br />
    <small>売上 {yen.format(row.bottles.reduce((sum, bottle) => sum + bottle.salesAmount, row.drinkSales))} / 原価 {yen.format(row.liquorCost)}</small>
    {hasDetails && <details><summary className="text-button">商品明細を表示</summary><CastProductDetails row={row} pos={pos} /></details>}
  </>;
}

export type CastDrinkPriceSummary = {
  unitPrice: number;
  quantity: number;
  salesAmount: number;
};

/** キャストドリンクを商品名ではなく、POSの販売単価ごとの杯数へまとめる。 */
export function summarizeCastDrinksByPrice(
  row: Pick<DailyCast, "posCastId" | "drinkAllocations">,
  pos?: PosClosingV3,
): CastDrinkPriceSummary[] {
  const grouped = new Map<number, CastDrinkPriceSummary>();
  const append = (unitPriceValue: number, quantity: number, salesAmount: number) => {
    // 画面上で同じ円額になる注文は、商品名が異なっても同じ行へまとめる。
    const unitPrice = Math.round(unitPriceValue);
    const current = grouped.get(unitPrice) || { unitPrice, quantity: 0, salesAmount: 0 };
    current.quantity += quantity;
    current.salesAmount += salesAmount;
    grouped.set(unitPrice, current);
  };

  let posDrinkCount = 0;
  pos?.transactions.forEach((transaction) => transaction.items.forEach((item) => {
    if (item.category !== "castDrink" || !item.backTargetCastIds.includes(row.posCastId)) return;
    const divisor = Math.max(1, item.backTargetCastIds.length);
    append(item.price, item.quantity, item.price * item.quantity / divisor);
    posDrinkCount += 1;
  }));

  // POS注文を復元できない旧保存データだけは、保存済み配賦売上から単価を復元する。
  if (posDrinkCount === 0) (row.drinkAllocations || []).forEach((drink) => {
    const unitPrice = drink.quantity > 0 ? drink.salesAmount / drink.quantity : drink.salesAmount;
    append(unitPrice, drink.quantity, drink.salesAmount);
  });
  return [...grouped.values()].sort((left, right) => left.unitPrice - right.unitPrice);
}

function CastProductDetails({ row, pos }: { row: DailyCast; pos?: PosClosingV3 }) {
  const bottleRows = row.bottles.map((bottle, index) => <tr key={`bottle-${bottle.sourceKey || `${bottle.itemId}-${index}`}`}>
    <td>{bottle.name}</td>
    <td>{bottle.kind === "champagneWine" ? "シャンパン・ワイン" : "キープボトル"}{bottle.specialCost ? "（特別原価）" : ""}</td>
    <td>{bottle.quantity}</td>
    <td>{yen.format(bottle.salesAmount)}</td>
    <td>{yen.format(bottle.costAmount)}</td>
    <td>{bottleTargetLabel(pos, row.posCastId, bottle)}</td>
  </tr>);
  const drinkRows = summarizeCastDrinksByPrice(row, pos).map((drink) => <tr key={`drink-price-${drink.unitPrice}`}>
    <td>{yen.format(drink.unitPrice)}</td><td>キャストドリンク</td><td>{drink.quantity}杯</td><td>{yen.format(drink.salesAmount)}</td><td>—</td><td>ドリンクバック対象</td>
  </tr>);
  const legacyDrinkRow = drinkRows.length === 0 && row.drinkSales > 0
    ? <tr key="legacy-drink"><td>ドリンク（旧保存データ）</td><td>キャストドリンク</td><td>—</td><td>{yen.format(row.drinkSales)}</td><td>—</td><td>ドリンクバック対象</td></tr>
    : null;
  return <Table headers={["商品・単価", "商品区分", "注文数量", "配賦売上", "配賦原価", "バック対象区分"]}>{[...bottleRows, ...drinkRows, legacyDrinkRow]}</Table>;
}

function bottleTargetLabel(pos: PosClosingV3 | undefined, posCastId: string, bottle: BottleAllocation) {
  if (!pos) return "旧データ（区分確認不可）";
  const matches = pos.transactions.flatMap((transaction) => transaction.items.flatMap((item, itemIndex) => {
    const sourceKey = posItemOccurrenceKey(transaction, itemIndex);
    const sourceMatches = bottle.sourceKey ? sourceKey === bottle.sourceKey : item.itemId === bottle.itemId && item.label === bottle.name && item.category === bottle.kind;
    return sourceMatches ? [{ transaction, itemIndex }] : [];
  }));
  // sourceKeyのない旧データで同一商品が複数回現れる場合は、誤った区分を推測しない。
  if (matches.length !== 1) return bottle.sourceKey ? "区分確認不可" : "旧データ（区分特定不可）";
  const { transaction, itemIndex } = matches[0];
  const { honShimeiIds, banaiExtensionIds } = bottleOrderContext(transaction, itemIndex);
  if (honShimeiIds.has(posCastId)) return "本指名";
  return banaiExtensionIds.has(posCastId) ? "場内延長" : "対象外";
}

function bottleOrderContext(transaction: PosTransaction, itemIndex: number) {
  const honShimeiIds = new Set(transaction.items.filter((item) => item.isHonShimei).map((item) => item.castId).filter((id): id is string => Boolean(id)));
  let banaiExtensionIds = new Set<string>();
  for (let index = 0; index <= itemIndex; index += 1) {
    const item = transaction.items[index];
    if (item.isBanaiExtension) banaiExtensionIds = new Set([...(item.banaiExtCastIds || []), item.castId].filter((id): id is string => Boolean(id)));
  }
  return { honShimeiIds, banaiExtensionIds };
}

export function retainMatchingSpecialCosts(
  previousPos: PosClosingV3 | null,
  nextPos: PosClosingV3,
  costs: Record<string, number>,
) {
  // 元のPOS商品を照合できない旧日次では、同じキー文字列だけを根拠に原価を移さない。
  if (!previousPos) return {};
  const result: Record<string, number> = {};
  const previousItems = new Map(previousPos?.transactions.flatMap((transaction) => transaction.items.map((item, itemIndex) => [
    posItemOccurrenceKey(transaction, itemIndex),
    item,
  ] as const)) || []);
  const previousItemIdCount = new Map<string, number>();
  const nextItemIdCount = new Map<string, number>();
  previousPos?.transactions.forEach((transaction) => transaction.items.forEach((item) => {
    previousItemIdCount.set(item.itemId, (previousItemIdCount.get(item.itemId) || 0) + 1);
  }));
  nextPos.transactions.forEach((transaction) => transaction.items.forEach((item) => {
    nextItemIdCount.set(item.itemId, (nextItemIdCount.get(item.itemId) || 0) + 1);
  }));

  nextPos.transactions.forEach((transaction) => transaction.items.forEach((item, itemIndex) => {
    const sourceKey = posItemOccurrenceKey(transaction, itemIndex);
    const previousItem = previousItems.get(sourceKey);
    const sameOccurrence = Boolean(previousItem
      && previousItem.itemId === item.itemId
      && previousItem.label === item.label
      && previousItem.category === item.category
      && previousItem.price === item.price
      && previousItem.quantity === item.quantity);
    if (sameOccurrence && Object.hasOwn(costs, sourceKey)) {
      result[sourceKey] = costs[sourceKey];
      return;
    }
    // 旧画面でitemId単位に保存された原価は、新旧双方に同じ商品が1件だけの時に限り引き継ぐ。
    if (sameOccurrence
      && Object.hasOwn(costs, item.itemId)
      && previousItemIdCount.get(item.itemId) === 1
      && nextItemIdCount.get(item.itemId) === 1) {
      result[sourceKey] = costs[item.itemId];
    }
  }));
  return result;
}

function initialStoredBottleCosts(initial: DailyClosing | null, posOverride?: PosClosingV3) {
  if (!initial) return {};
  const costs: Record<string, number> = {};
  const sourcePos = posOverride || initial.posSnapshot;
  initial.casts.forEach((row) => row.bottles.forEach((bottle) => {
    if (!Number.isFinite(bottle.costAmount) || !Number.isFinite(bottle.quantity) || bottle.quantity <= 0) return;
    const unitCost = Math.max(0, Math.round(bottle.costAmount * posTargetCount(sourcePos, bottle) / bottle.quantity));
    if (bottle.sourceKey) {
      costs[bottle.sourceKey] = unitCost;
      return;
    }
    // 旧保存形式はitemId単位だったため、その値をfallbackとして保持し、該当する各出現キーにも展開する。
    const occurrences = sourcePos?.transactions.flatMap((transaction) => transaction.items.flatMap((item, itemIndex) =>
      item.itemId === bottle.itemId ? [{ transaction, itemIndex }] : [])) || [];
    // sourceKeyのない旧保存明細は、同一itemIdが一度だけ出現する場合に限り自動復元する。
    // 複数出現時は対応関係を推測せず、注文ごとの特別原価入力を必須にする。
    if (occurrences.length === 1) {
      costs[bottle.itemId] = unitCost;
      costs[posItemOccurrenceKey(occurrences[0].transaction, occurrences[0].itemIndex)] = unitCost;
    }
  }));
  return costs;
}

function posTargetCount(pos: PosClosingV3 | undefined, bottle: BottleAllocation) {
  if (!pos) return 1;
  const occurrence = pos.transactions.flatMap((transaction) => transaction.items.map((item, itemIndex) => ({ transaction, item, itemIndex })))
    .find(({ transaction, item, itemIndex }) => bottle.sourceKey
      ? posItemOccurrenceKey(transaction, itemIndex) === bottle.sourceKey
      : item.itemId === bottle.itemId);
  if (!occurrence) return 1;
  const salesTotal = occurrence.item.price * occurrence.item.quantity;
  if (bottle.salesAmount > 0 && salesTotal > 0) return Math.max(1, Math.round(salesTotal / bottle.salesAmount));
  return Math.max(1, occurrence.item.backTargetCastIds.length);
}

function specialCostValue(costs: Record<string, number>, bottle: Pick<MissingBottleCost, "sourceKey" | "item">) {
  if (Object.hasOwn(costs, bottle.sourceKey)) return costs[bottle.sourceKey];
  // Ver2.7以前にitemIdをキーとして保存・復元していた画面との互換用。
  return Object.hasOwn(costs, bottle.item.itemId) ? costs[bottle.item.itemId] : undefined;
}

function occurrenceSpecialCosts(pos: PosClosingV3, costs: Record<string, number>) {
  const result: Record<string, number> = {};
  pos.transactions.forEach((transaction) => transaction.items.forEach((item, itemIndex) => {
    const sourceKey = posItemOccurrenceKey(transaction, itemIndex);
    const value = Object.hasOwn(costs, sourceKey) ? costs[sourceKey] : costs[item.itemId];
    if (Number.isFinite(value) && value >= 0) result[sourceKey] = value;
  }));
  return result;
}
