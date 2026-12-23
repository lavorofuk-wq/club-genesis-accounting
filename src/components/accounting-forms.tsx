"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { User } from "firebase/auth";
import { secureRandomUUID } from "@/lib/crypto-compat";
import type { CashReconciliation, CastRecord, CastAccountingInput, ResolvedCastAccountingInput, CastReward, CastSalesBackBreakdown, CastSalesBottleSummary, CastSalesReport, DailyClosing, LegacyBottleClassification, MonthlyAdjustments } from "@/domain/gms";
import { beautyClosingsForExport } from "@/domain/beauty-export";
import { projectDailyWorkAllowances } from "@/domain/daily-work-allowance-preview";
import { findUnclassifiedLegacyBottles, normalizeMonthlyAdjustments } from "@/domain/gms";
import { validateExpenseExport, type ExpenseExportInput } from "@/domain/expense-export";
import { buildBalanceExportReport, type BalanceExportInput } from "@/domain/balance-export";
import {
  buildMonthlySnapshot, calculateMonthlyAccounting, canFinalizeMonthlyAccounting, monthlySourceFingerprint,
  type AccountingWorkspaceData, type MonthlyAccountingResults,
} from "@/domain/month-accounting";
import { approveClosing, cancelAccountingMonthClosing, finalizeAccountingMonth, reopenAccountingMonth, returnClosing, saveMonthlyAdjustments } from "@/lib/firebase/repository";
import { Card, Field, MoneyInput, StatusPill, Table, currentMonth, today, yen } from "./ui";
import { summarizeCastDrinksByPrice } from "./store-work";
import { useRecoverableState, useUpdateDraftBusy } from "./update-drafts";
import { cashDayIssues, cashFundingIssues, cashLedgerIssues, type CashFundingSummary } from "@/domain/cash-funding";
import { IntroducerPayments } from "./introducer-payments";
import { StaffPayroll } from "./staff-payroll";
import { CastPayRatio } from "./cast-pay-ratio";
import { CastReceiptExport } from "./cast-receipt-export";
import { CastSalesRankingExport } from "./cast-sales-ranking-export";
import { buildCastSalesRankingRoster } from "@/domain/cast-sales-ranking";
import { IntroducerStatementExport } from "./introducer-statement-export";
import { PayrollExport } from "./payroll-export";
import { CastAccountingInputs } from "./cast-accounting-inputs";
import { AccountingExpenseInputs } from "./accounting-expense-inputs";
import { DEFAULT_CONSUMPTION_TAX_RATE, EXPENSE_LABELS, FIXED_EXPENSE_ACCOUNTS, validateAccountingExpenseInputs, validateConsumptionTaxRate } from "@/domain/accounting-expenses";

type Props = { data: AccountingWorkspaceData; user: User; busy: boolean; run: (action: () => Promise<unknown>, message: string) => Promise<boolean>; onDirtyChange?: (dirty: boolean) => void };
/** 税率の入力文字列はUI下書きで保持し、計算・保存・確定には数値だけを渡す。 */
type MonthlyAdjustmentDraft = MonthlyAdjustments & { consumptionTaxRateInput?: string };
type Section = "approval" | "castInputs" | "castSales" | "castRewards" | "introducers" | "staffPayroll" | "driverPayroll" | "expenses" | "balance";

const statusLabel = { submitted: "確認待ち", returned: "差戻し中", approved: "承認済み", withdrawn: "店舗編集中（取下げ）" } as const;
const expenseLabels: Record<string, string> = EXPENSE_LABELS;
const classificationLabels: Record<LegacyBottleClassification, string> = { honShimei: "本指名", jonaiExtension: "場内延長", excluded: "対象外" };

export function AccountingForms({ section, ...props }: Props & { section: Section }) {
  if (section === "approval") return <ApprovalView {...props} />;
  if (section === "castInputs") return <CastAccountingInputs {...props} />;
  return <MonthlyAccounting section={section} {...props} />;
}

export function closingReviewKey(closing: DailyClosing, closings: DailyClosing[]) {
  const previous = closings.filter((row) => row.businessDate < closing.businessDate)
    .sort((a, b) => a.businessDate.localeCompare(b.businessDate) || a.id.localeCompare(b.id)).at(-1);
  return JSON.stringify({ revision: [closing.id, closing.status, closing.updatedAt, closing.checksum],
    cash: closing.cash, previous: previous && { id: previous.id, businessDate: previous.businessDate, cash: previous.cash },
    // 前々日以前の変更は繰越不整合として検出する。全過去cashを各行のキーへ複製しない。
    issues: closingApprovalCashIssues(closing, closings) });
}

export function closingApprovalCashIssues(closing: DailyClosing, closings: DailyClosing[]) {
  return [...new Set([...cashDayIssues(closing, closings),
    ...cashLedgerIssues(closings.filter((row) => row.businessDate <= closing.businessDate), closing.businessDate.slice(0, 7))])];
}

function accountingMonthLockMessage(data: AccountingWorkspaceData, businessDate: string) {
  const state = data.monthStates.find((row) => row.month === businessDate.slice(0, 7));
  if (state?.status === "closed") return "月次確定済みです。承認・差戻しを行うには先に月次確定を解除してください。";
  if (state?.status === "closing") return "月次確定処理中です。処理完了後に最新データを読み込んでください。";
  return "";
}

function ApprovalView({ data, user, busy, run }: Props) {
  const [expanded, setExpanded] = useRecoverableState("accounting.approval.expanded", "");
  const [pastDate, setPastDate] = useRecoverableState("accounting.approval.pastDate", "");
  const [reviewed, setReviewed] = useState<Record<string, boolean>>({});
  const endDate = today();
  const firstDay = new Date(`${endDate}T00:00:00.000Z`);
  firstDay.setUTCDate(firstDay.getUTCDate() - 4);
  const startDate = firstDay.toISOString().slice(0, 10);
  firstDay.setUTCDate(firstDay.getUTCDate() - 1);
  const lastPastDate = firstDay.toISOString().slice(0, 10);
  const recent = data.closings.filter((row) => row.status !== "withdrawn"
    && row.businessDate >= startDate && row.businessDate <= endDate);
  const olderPending = data.closings.filter((row) => row.businessDate < startDate
    && (row.status === "submitted" || row.status === "returned"));
  const pastDateOutOfRange = pastDate > lastPastDate;
  const pastApproved = pastDate && !pastDateOutOfRange
    ? data.closings.filter((row) => row.businessDate === pastDate && row.status === "approved")
    : [];
  const visibleClosings = [...recent, ...olderPending, ...pastApproved];
  const reviewKeys = JSON.stringify(visibleClosings.map((row) => closingReviewKey(row, data.closings)).sort());
  useEffect(() => {
    const currentKeys = new Set<string>(JSON.parse(reviewKeys) as string[]);
    // 前提変更で失効した確認は破棄する。後から金額が元へ戻っても確認済みを復元しない。
    setReviewed((rows) => Object.fromEntries(Object.entries(rows).filter(([key]) => currentKeys.has(key))));
  }, [reviewKeys]);
  const expandedClosing = visibleClosings.find((row) => row.id === expanded);
  const workAllowances = useMemo(() => expandedClosing ? projectDailyWorkAllowances(data, expandedClosing) : undefined, [data, expandedClosing]);
  const cards = [
    { id: "recent", title: "店舗送信データの確認・承認",
      description: `営業日付 ${startDate}〜${endDate}。詳細で店舗データと現金照合を確認してから承認します。`, rows: recent },
    ...(olderPending.length ? [{ id: "older", title: "過去の確認待ち・差戻し",
      description: "直近5日より前の確認待ち・差戻しデータを確認できます。", rows: olderPending }] : []),
    { id: "pastApproved", title: "過去の承認済みデータ",
      description: "直近5日より前の承認済みデータを営業日で検索し、詳細確認や差戻しができます。", rows: pastApproved },
  ];
  const pastApprovedEmpty = !pastDate ? "営業日を指定してください。"
    : pastDateOutOfRange ? `${lastPastDate}以前の営業日を指定してください。`
    : "指定した営業日の承認済みデータはありません。";
  return <div className="grid">
    <div className="grid metrics">
      <Metric label="経理確認待ち" value={`${data.closings.filter((row) => row.status === "submitted").length}件`} />
      <Metric label="承認済み" value={`${data.closings.filter((row) => row.status === "approved").length}件`} />
      <Metric label="差戻し" value={`${data.closings.filter((row) => row.status === "returned").length}件`} />
      <Metric label="当月承認売上" value={yen.format(data.closings.filter((row) => row.status === "approved" && row.businessDate.startsWith(currentMonth())).reduce((sum, row) => sum + row.sales.totalSales, 0))} />
    </div>
    {cards.map(({ id, title, description, rows }) => <Card key={id} title={title} description={description}
      action={id === "pastApproved" ? <Field label="営業日"><input className="input" type="date" max={lastPastDate}
        value={pastDate} onChange={(event) => setPastDate(event.target.value)} disabled={busy} /></Field> : undefined}>
      <Table headers={["営業日", "状態", "総売上", "経費・支払", "営業終了時現金", "照合", "操作"]}
        empty={id === "pastApproved" ? pastApprovedEmpty : "直近5日間の店舗送信データはありません。"}>
        {rows.map((row) => {
          const revisionKey = closingReviewKey(row, data.closings);
          const isReviewed = Boolean(reviewed[revisionKey]);
          const monthLock = accountingMonthLockMessage(data, row.businessDate);
          const fundingProblems = closingApprovalCashIssues(row, data.closings);
          return <tr key={row.id}><td>{row.businessDate}</td><td><StatusPill tone={row.status === "approved" ? "good" : row.status === "returned" ? "danger" : "warn"}>{statusLabel[row.status]}</StatusPill></td><td>{yen.format(row.sales.totalSales)}</td><td>{yen.format(row.cash.expenseAndPaymentTotal)}</td><td>{yen.format(row.cash.actualClosingCash)}</td><td><StatusPill tone={!fundingProblems.length ? "good" : "warn"}>{!fundingProblems.length ? "照合確認済み" : !row.cash.funding ? "補充・返済未入力" : "要確認"}</StatusPill></td><td><div className="row-actions">
            <button className="button secondary mini" disabled={busy} onClick={() => setExpanded(expanded === row.id ? "" : row.id)}>{expanded === row.id ? "閉じる" : "詳細"}</button>
            {row.status === "submitted" && <button className="button mini" title={monthLock || fundingProblems[0] || (!isReviewed ? "詳細下部の確認ボタンを押してください。" : undefined)} disabled={busy || Boolean(monthLock) || !isReviewed || (row.integrityIssues?.length || 0) > 0 || fundingProblems.length > 0} onClick={() => { if (window.confirm(`${row.businessDate}の店舗データと現金照合を承認しますか？`)) void run(() => approveClosing(row.id, { businessDate: row.businessDate, updatedAt: row.updatedAt, checksum: row.checksum, submissionId: row.submissionId }, user), "店舗データを承認しました。"); }}>承認</button>}
            {(row.status === "submitted" || row.status === "approved") && <button className="button danger mini" title={monthLock || undefined} disabled={busy || Boolean(monthLock)} onClick={() => {
              if (row.status === "approved" && !window.confirm(`${row.businessDate}の承認を取り消して店舗へ差し戻しますか？\n再送・再承認されるまで月次集計から除外されます。`)) return;
              const reason = window.prompt(row.status === "approved" ? "承認後の差戻し理由を入力してください（500文字以内）。" : "差戻し理由を入力してください（500文字以内）。");
              if (reason?.trim()) void run(() => returnClosing(row.id, { businessDate: row.businessDate, updatedAt: row.updatedAt, checksum: row.checksum, submissionId: row.submissionId }, reason, user), "店舗へ差し戻しました。");
            }}>差戻し</button>}
            {monthLock && <small className="text-danger">{monthLock}</small>}
            {fundingProblems.length > 0 && <small className="text-danger">{fundingProblems[0]}</small>}
          </div></td></tr>;
        })}
      </Table>
      {expandedClosing && rows.includes(expandedClosing) && <ClosingDetail closing={expandedClosing} closings={data.closings} workAllowances={workAllowances} reviewed={Boolean(reviewed[closingReviewKey(expandedClosing, data.closings)])} disabled={busy || Boolean(accountingMonthLockMessage(data, expandedClosing.businessDate))} onReviewed={() => setReviewed((rows) => ({ ...rows, [closingReviewKey(expandedClosing, data.closings)]: true }))} />}
      {id === "recent" && expanded && !data.closings.some((row) => row.id === expanded) && <div className="notice error">対象データが更新されたため、最新データを読み込んでください。</div>}
    </Card>)}
  </div>;
}

function ClosingDetail({ closing, closings, reviewed, disabled, onReviewed, workAllowances }: { closing: DailyClosing; closings: DailyClosing[]; reviewed: boolean; disabled: boolean; onReviewed: () => void; workAllowances?: ReturnType<typeof projectDailyWorkAllowances> }) {
  const expenseTotal = closing.expenses.reduce((sum, row) => sum + row.amount, 0);
  const regularDaily = closing.casts.filter((row) => row.kind === "regular").reduce((sum, row) => sum + row.dailyPayment, 0);
  const trialDaily = closing.casts.filter((row) => row.kind === "trial").reduce((sum, row) => sum + row.dailyPayment, 0);
  const staffDaily = closing.staffWork.reduce((sum, row) => sum + row.dailyPayment, 0);
  const employeeDaily = (closing.employeePayments || []).reduce((sum, row) => sum + row.dailyPayment, 0);
  const driverDaily = closing.drivers.reduce((sum, row) => sum + row.dailyPayment, 0);
  const fundingProblems = closingApprovalCashIssues(closing, closings);
  return <div className="detail-panel">
    {(closing.integrityIssues?.length || 0) > 0 && <div className="notice error"><strong>この営業日のデータが不完全です。</strong><ul>{closing.integrityIssues?.map((issue) => <li key={issue}>{issue}</li>)}</ul></div>}
    {closing.returnReason && <div className="notice error"><strong>差戻し理由</strong><br />{closing.returnReason}</div>}
    <div className="summary-strip"><span><small>総売上</small><strong>{yen.format(closing.sales.totalSales)}</strong></span><span><small>現金売上</small><strong>{yen.format(closing.sales.cashSales)}</strong></span><span><small>カード売上</small><strong>{yen.format(closing.sales.cardSales)}</strong></span><span><small>現金照合</small><strong className={fundingProblems.length ? "text-danger" : "text-good"}>{!fundingProblems.length ? "照合確認済み" : !closing.cash.funding ? "補充・返済未入力" : "要確認"}</strong></span></div>
    <h3>店舗データプレビュー</h3>
    {workAllowances && <p className="muted compact-text">美容室手当・キャスト送迎代は最新の登録内容を表示しています。</p>}
    {workAllowances?.issues.length ? <div className="notice warn"><strong>美容室手当・送迎代の登録を確認してください。</strong><ul>{workAllowances.issues.map((issue) => <li key={issue}>{issue}</li>)}</ul></div> : null}
    <Table headers={["キャスト", "出退勤・時間", "本指名/場内/同伴", "本指名売上", "場内延長売上", "ボトル・ドリンク明細", "手当・控除"]}>
      {closing.casts.map((row, index) => {
        const displayed = workAllowances?.casts.find((item) => item.index === index && item.posCastId === row.posCastId);
        const beauty = workAllowances ? displayed?.beautyAllowance : row.beautyAllowance;
        const transport = workAllowances ? displayed?.transportFee : row.transportFee;
        return <tr key={row.posCastId}><td><strong>{row.name}</strong><br /><small>{row.kind === "trial" ? "体入" : "在籍"}</small></td><td>{row.startTime}–{row.endTime}<br />{row.hours}時間</td><td>{row.honShimeiCount} / {row.banaiShimeiCount} / {row.dohanCount}</td><td>{yen.format(row.honShimeiSales)}</td><td>{yen.format(row.jonaiExtensionSales)}</td><td className="wrap-cell"><ClosingCastProductDetails row={row} pos={closing.posSnapshot} /></td><td className="wrap-cell">美容室 {typeof beauty === "number" ? yen.format(beauty) : "要確認"}<br />日払い {yen.format(row.dailyPayment)}<br />立替 {yen.format(row.advancePayment)}<br />送迎 {typeof transport === "number" ? yen.format(transport) : "要確認"}</td></tr>;
      })}
    </Table>
    <h3>スタッフ・送迎ドライバー</h3>
    <p className="muted compact-text">登録時時給は店舗入力時の保存値です。在籍スタッフの未確定月（2026年9月以降）は月度時給で給与計算します。</p>
    <Table headers={["区分", "名前", "勤務・給与基準", "日払い"]}>{[
      ...closing.staffWork.map((row) => <tr key={`staff-${row.staffId}`}><td>{row.kind === "trial" ? "体入スタッフ" : "スタッフ"}</td><td>{row.name}</td><td>{row.startTime}–{row.endTime}（{row.hours}時間）<br /><small>登録時時給 {yen.format(row.hourlyRate)}</small></td><td>{yen.format(row.dailyPayment)}</td></tr>),
      ...(closing.employeePayments || []).map((row) => <tr key={`employee-${row.staffId}`}><td>社員</td><td>{row.name}</td><td>日払い</td><td>{yen.format(row.dailyPayment)}</td></tr>),
      ...closing.drivers.map((row) => <tr key={`driver-${row.driverId}`}><td>送迎ドライバー</td><td>{row.name}</td><td>日給 {yen.format(row.dailyRate)}</td><td>{yen.format(row.dailyPayment)}</td></tr>),
    ]}</Table>
    <h3>現金照合データプレビュー</h3>
    <div className="grid two"><Table headers={["当日経費", "支払先", "金額"]}>{closing.expenses.map((row) => <tr key={row.id}><td>{expenseLabels[row.category] || row.category || "科目未設定"}</td><td>{row.payee}</td><td>{yen.format(row.amount)}</td></tr>)}</Table><Table headers={["現金支払内訳", "金額"]}>
      <tr><td>経費総計</td><td>{yen.format(expenseTotal)}</td></tr><tr><td>在籍キャスト日払い</td><td>{yen.format(regularDaily)}</td></tr><tr><td>体入キャスト即日払い</td><td>{yen.format(trialDaily)}</td></tr><tr><td>スタッフ日払い</td><td>{yen.format(staffDaily)}</td></tr><tr><td>社員日払い</td><td>{yen.format(employeeDaily)}</td></tr><tr><td>ドライバー日払い</td><td>{yen.format(driverDaily)}</td></tr><tr><td>派遣キャスト支払</td><td>{yen.format(closing.dispatchCastPayment)}</td></tr><tr><td>派遣スタッフ支払</td><td>{yen.format(closing.dispatchStaffPayment)}</td></tr><tr><td>派遣手数料</td><td>{yen.format(closing.dispatchFee)}</td></tr><tr className="total-row"><td>経費・支払合計</td><td><strong>{yen.format(closing.cash.expenseAndPaymentTotal)}</strong></td></tr>
    </Table></div>
    <Table headers={["現金照合計算", "金額"]}><tr><td>現金売上 ＋ つり銭</td><td>{yen.format(closing.cash.cashSales + closing.cash.cashFloat)}</td></tr><tr><td>営業終了時の計算上現金残額</td><td>{yen.format(closing.cash.expectedClosingCash)}</td></tr><tr><td>営業による現金収支（補充・返済を除く）</td><td>{yen.format(closing.cash.cashProfit)}</td></tr><tr><td>記録済みの営業終了時現金額</td><td>{yen.format(closing.cash.actualClosingCash)}</td></tr><tr><td>記録済みの現金差額</td><td className={closing.cash.difference ? "text-danger" : "text-good"}>{yen.format(closing.cash.difference)}</td></tr><tr className="total-row"><td>照合確認</td><td className={fundingProblems.length ? "text-danger" : "text-good"}><strong>{!fundingProblems.length ? "照合確認済み" : !closing.cash.funding ? "補充・返済未入力" : "要確認"}</strong></td></tr><tr><td>酒代納品書分（当日現金控除外）</td><td>{yen.format(closing.liquorDeliveryAmount)}</td></tr></Table>
    <CashFundingDetail cash={closing.cash} dependencyIssues={fundingProblems} />
    {closing.status === "submitted" && <div className="actions top-gap"><button className="button" disabled={disabled || reviewed || (closing.integrityIssues?.length || 0) > 0 || fundingProblems.length > 0} onClick={onReviewed}>{reviewed ? "全項目を確認済み" : "店舗・現金プレビューの全項目を確認済みにする"}</button></div>}
  </div>;
}

export function CashFundingDetail({ cash, dependencyIssues = [] }: { cash: CashReconciliation; dependencyIssues?: string[] }) {
  const funding = cash.funding;
  if (!funding) return <div className="notice warn top-gap"><strong>補充・返済未入力／要確認</strong><p>この営業日の補充元・会社送金・実際の返済額を確認してください。未記録の金額を0円として補完しません。保存済みの現金実在高・差額は記録として保持しています。</p>{dependencyIssues.length > 0 && <ul>{dependencyIssues.map((issue) => <li key={issue}>{issue}</li>)}</ul>}</div>;
  const issues = cashFundingIssues(cash);
  if (issues.length > 0) return <div className="notice error top-gap"><strong>現金補充・返済の記録を確認してください。</strong><ul>{issues.map((issue) => <li key={issue}>{issue}</li>)}</ul></div>;
  return <div className="top-gap">
    <h3>現金補充・返済（損益とは別管理）</h3>
    {dependencyIssues.length > 0 && <div className="notice error"><strong>前営業日との照合が必要です。保存済みの補充・返済額は自動変更していません。</strong><ul>{dependencyIssues.map((issue) => <li key={issue}>{issue}</li>)}</ul></div>}
    <p className="muted compact-text">会社補充は返済不要です。個人補充は借りとして管理し、確認された実際の返済額を記録しています。過去の入力を修正しても、この返済実績を推奨額へ自動変更しません。</p>
    <Table headers={["区分", "金額・内容"]}>
      <tr><td>前営業日</td><td>{funding.previousBusinessDate || "初回（前営業日なし）"}</td></tr>
      <tr><td>前営業日の現金残高</td><td>{yen.format(funding.previousClosingCash)}</td></tr>
      <tr><td>営業開始時のつり銭不足</td><td>{yen.format(funding.openingShortfall)}</td></tr>
      <tr><td>繰越した個人未返済残高</td><td>{yen.format(funding.openingPersonalDebt)}</td></tr>
      <tr><td>会社からの補充（返済不要）</td><td>{yen.format(funding.companyReplenishment)}</td></tr>
      <tr><td>個人による補充（借り）</td><td>{yen.format(funding.personalReplenishment)}</td></tr>
      <tr><td>会社からの送金（返済原資）</td><td>{yen.format(funding.companyTransfer)}</td></tr>
      <tr><td>個人への実際の返済</td><td>{yen.format(funding.personalRepayment)}</td></tr>
      <tr className="total-row"><td>翌営業日へ繰り越す個人未返済残高</td><td><strong>{yen.format(funding.closingPersonalDebt)}</strong></td></tr>
    </Table>
  </div>;
}

export function MonthlyCashFunding({ summary }: { summary?: CashFundingSummary }) {
  return <Card title="現金補充・返済と個人未返済残高" description="売上・経費・利益には含めません。承認済みの現金移動を集計し、個人未返済残高は翌月へ繰り越します。">
    {summary ? <>
      <p className="muted compact-text">管理対象の承認済み営業日：{summary.managedDays}日</p>
      <Table headers={["区分", "金額"]}>
        <tr><td>集計開始時の個人未返済残高</td><td>{yen.format(summary.openingPersonalDebt)}</td></tr>
        <tr><td>会社からの補充（返済不要）</td><td>{yen.format(summary.companyReplenishment)}</td></tr>
        <tr><td>個人による補充（借り）</td><td>{yen.format(summary.personalReplenishment)}</td></tr>
        <tr><td>会社からの送金（返済原資）</td><td>{yen.format(summary.companyTransfer)}</td></tr>
        <tr><td>個人への返済</td><td>{yen.format(summary.personalRepayment)}</td></tr>
        <tr className="total-row"><td>個人未返済残高（翌月繰越）</td><td><strong>{yen.format(summary.closingPersonalDebt)}</strong></td></tr>
        <tr className="total-row"><td>現金残高への増減（補充＋送金－返済）</td><td><strong>{yen.format(summary.netCashMovement)}</strong></td></tr>
      </Table>
    </> : <div className="notice">補充・返済の集計は未確定または未記録です。未承認日次・警告を確認してください。旧確定データには後から追加しません。</div>}
  </Card>;
}

export function ClosingCastProductDetails({
  row,
  pos,
}: {
  row: DailyClosing["casts"][number];
  pos: DailyClosing["posSnapshot"];
}) {
  const drinks = summarizeCastDrinksByPrice(row, pos);
  return <>
    {row.bottles.map((bottle, index) => <div key={`${bottle.sourceKey || bottle.itemId}-${index}`}><strong>{bottle.name} ×{bottle.quantity}</strong><br /><small>売上 {yen.format(bottle.salesAmount)} / 原価 {yen.format(bottle.costAmount)}{bottle.specialCost ? "（特別原価）" : ""}</small></div>)}
    {drinks.map((drink) => <div key={`drink-price-${drink.unitPrice}`}><strong>{yen.format(drink.unitPrice)}　{drink.quantity}杯</strong><br /><small>配賦売上 {yen.format(drink.salesAmount)}</small></div>)}
    {!row.bottles.length && drinks.length === 0 && (row.drinkSales ? <>キャストドリンク {yen.format(row.drinkSales)}</> : "—")}
  </>;
}

function MonthlyAccounting({ section, data, user, busy, run, onDirtyChange }: Props & { section: Exclude<Section, "approval" | "castInputs"> }) {
  const [month, setMonth] = useRecoverableState("accounting.monthly.month", currentMonth());
  const stored = data.adjustments.find((row) => row.month === month);
  const [adjustments, setAdjustments] = useRecoverableState<MonthlyAdjustmentDraft>("accounting.monthly.adjustments", () => blankAdjustments(month, stored));
  // 画面遷移は親で破棄確認済み。対象月を保ち、遷移先の初回描画から保存済みの値だけを使う。
  const [draftSection, setDraftSection] = useState(section);
  if (draftSection !== section) {
    setDraftSection(section);
    setAdjustments(blankAdjustments(month, stored));
  }
  const calculationAdjustments = useMemo(() => monthlyAdjustmentsForCalculation(adjustments), [adjustments]);
  const loadedAdjustments = useRef({ month, rows: data.adjustments, value: blankAdjustments(month, stored) });
  useEffect(() => {
    const previous = loadedAdjustments.current;
    if (previous.month === month && previous.rows === data.adjustments) return;
    const next = blankAdjustments(month, data.adjustments.find((row) => row.month === month));
    loadedAdjustments.current = { month, rows: data.adjustments, value: next };
    setAdjustments((current) => {
      if (previous.month !== month) return next;
      // Preserve unsaved input when another account saves the common monthly revision.
      // A successful save of this exact payload may adopt the new server revision.
      if (adjustmentSignature(current) === adjustmentSignature(previous.value)
        || adjustmentSignature(current) === adjustmentSignature(next)) return next;
      return current;
    });
  }, [data.adjustments, month, setAdjustments]);
  const state = data.monthStates.find((row) => row.month === month);
  const closed = state?.status === "closed";
  const currentSnapshot = closed ? data.monthSnapshots.find((row) => row.month === month && row.revision === state.currentSnapshotRevision) : undefined;
  const storedAdjustments = blankAdjustments(month, stored);
  const adjustmentsDirty = adjustmentSignature(adjustments) !== adjustmentSignature(storedAdjustments);
  const expenseInputError = useMemo(() => {
    if (closed) return "";
    try { validateAccountingExpenseInputs(adjustments.expenseInputs, month, data.closings); return ""; }
    catch (error) { return error instanceof Error ? error.message : "追加入力した経費を確認してください。"; }
  }, [adjustments.expenseInputs, closed, data.closings, month]);
  const fixedExpenseError = !closed && adjustments.fixedExpenses.some((row) => !row.account.trim() || !Number.isFinite(row.amount) || row.amount < 0) ? "固定経費の科目と金額を確認してください。" : "";
  const consumptionTaxRateError = closed ? "" : consumptionTaxRateDraftError(adjustments);
  const adjustmentsStale = !closed && (adjustments.revision || 0) !== (storedAdjustments.revision || 0);
  useEffect(() => {
    onDirtyChange?.(adjustmentsDirty);
    return () => onDirtyChange?.(false);
  }, [adjustmentsDirty, onDirtyChange]);
  const allLegacyBottles = useMemo(() => findUnclassifiedLegacyBottles(data.closings, month, { ...adjustments, legacyBottleClassifications: {} }), [adjustments, data.closings, month]);
  const pendingLegacy = allLegacyBottles.filter((row) => !adjustments.legacyBottleClassifications?.[row.sourceKey]);
  const legacyDirty = classificationSignature(adjustments) !== classificationSignature(storedAdjustments);
  const calculationsBlocked = !closed && (pendingLegacy.length > 0 || legacyDirty);
  const calculation = useMemo(() => {
    // 確定済み月は現在のマスタ・日次を再計算せず、保存済みの税額と支給額を使う。
    if (closed) return { results: undefined, error: "" };
    try { return { results: calculateMonthlyAccounting(data, month, calculationAdjustments, data.introducerEntryEvents), error: "" }; }
    catch (error) { return { results: undefined, error: error instanceof Error ? error.message : "計算元データを確認してください。" }; }
  }, [calculationAdjustments, closed, data, month]);
  const liveResults = calculation.results;
  const results = closed ? currentSnapshot : calculationsBlocked ? undefined : liveResults;
  const exportClosings = useMemo(() => beautyClosingsForExport(data, month, currentSnapshot), [data, month, currentSnapshot]);
  const castSalesBeautyContext = useMemo(() => closed ? undefined : {
    closings: exportClosings, casts: [...new Map([...data.archivedCasts, ...data.casts].map((cast) => [cast.id, cast])).values()],
  }, [closed, exportClosings, data.archivedCasts, data.casts]);
  const payrollExportInput = useMemo(() => results ? {
    results, closings: exportClosings, month, snapshot: currentSnapshot, staff: data.staff, archivedStaff: data.archivedStaff,
  } : undefined, [results, exportClosings, month, currentSnapshot, data.staff, data.archivedStaff]);
  const rankingRoster = useMemo(() => {
    if (!results) return { value: undefined, error: "" };
    if (closed) return { value: currentSnapshot?.castSalesRankingRoster, error: "" };
    try { return { value: buildCastSalesRankingRoster(results, [...data.casts, ...data.archivedCasts], month), error: "" }; }
    catch (error) { return { value: undefined, error: error instanceof Error ? error.message : "順位表の在籍者名簿を確認してください。" }; }
  }, [results, closed, currentSnapshot, data.casts, data.archivedCasts, month]);
  const approved = data.closings.filter((row) => row.status === "approved" && row.businessDate.startsWith(month));
  const finalizeCheck = closed || !liveResults
    ? { allowed: false, unclassified: [], unresolvedDaily: [], integrityIssues: [] }
    : canFinalizeMonthlyAccounting(data, month, calculationAdjustments, true);
  const monthlyCashProblems = closed ? [] : cashLedgerIssues(data.closings, month);
  const setMap = (key: "withholdingByCast" | "staffSalesAllowance" | "staffBottleAllowance" , id: string, value: number) => setAdjustments((row) => ({ ...row, [key]: { ...row[key], [id]: value } }));
  const saveDisabled = busy || closed || state?.status === "closing" || adjustmentsStale || Boolean(expenseInputError) || Boolean(fixedExpenseError) || Boolean(consumptionTaxRateError) || !adjustmentsDirty;
  const save = () => saveDisabled ? Promise.resolve(false) : run(() => saveMonthlyAdjustments(calculationAdjustments, user), `${month}の経理入力を保存しました。`);
  const finalize = () => {
    if (closed || !liveResults || adjustmentsDirty || adjustmentsStale || calculationsBlocked || consumptionTaxRateError || fixedExpenseError || rankingRoster.error || !finalizeCheck.allowed) return;
    if (!window.confirm(`${month}を月次確定しますか？\n確定後は日次承認・差戻し・経理入力を変更できません。`)) return;
    void run(async () => {
      const fingerprint = await monthlySourceFingerprint(data, month, calculationAdjustments, data.introducerEntryEvents);
      const snapshot = buildMonthlySnapshot(month, 0, fingerprint, calculationAdjustments, liveResults, data.closings, user.uid, new Date().toISOString(), rankingRoster.value);
      await finalizeAccountingMonth(month, snapshot, state?.revision || 0, user);
    }, `${month}を月次確定しました。`);
  };
  const reopen = () => {
    if (!state || state.status !== "closed" || !window.confirm(`${month}の月次確定を解除しますか？\n解除後は最新の承認済みデータから再計算されます。`)) return;
    void run(() => reopenAccountingMonth(month, state.revision, user), `${month}の月次確定を解除しました。`);
  };
  const cancelClosing = () => {
    if (!state || state.status !== "closing" || !window.confirm(`${month}の月次確定処理を中止しますか？\n別の端末で処理中でないことを確認してください。`)) return;
    void run(() => cancelAccountingMonthClosing(month, state.revision, user), `${month}の月次確定処理を中止しました。`);
  };
  const locked = closed || state?.status === "closing";
  const changeMonth = (nextMonth: string) => {
    if (nextMonth === month) return;
    if (adjustmentsDirty && !window.confirm(`${month}の未保存の経理入力を破棄して、${nextMonth}へ移動しますか？`)) return;
    setMonth(nextMonth);
  };
  return <div className="grid">
    <Card><div className="month-toolbar"><Field label="対象月"><input className="input" type="month" value={month} onChange={(event) => changeMonth(event.target.value)} /></Field><span>承認済み営業日 <strong>{results?.approvedDays ?? approved.length}日</strong></span>{state?.status === "closed" ? <StatusPill tone="good">月次確定済み 第{state.currentSnapshotRevision}版</StatusPill> : state?.status === "closing" ? <StatusPill tone="warn">月次確定処理中</StatusPill> : <StatusPill>未確定</StatusPill>}{!closed && state?.status !== "closing" && (section !== "castSales" || adjustmentsDirty) && <button className="button" disabled={saveDisabled} onClick={() => void save()}>経理入力を保存</button>}{!closed && state?.status !== "closing" && <button className="button secondary" disabled={busy || adjustmentsDirty || adjustmentsStale || calculationsBlocked || Boolean(consumptionTaxRateError) || Boolean(fixedExpenseError) || Boolean(rankingRoster.error) || !finalizeCheck.allowed} onClick={finalize}>月次確定</button>}{state?.status === "closing" && <button className="button danger" disabled={busy} onClick={cancelClosing}>確定処理を中止</button>}{closed && <button className="button danger" disabled={busy} onClick={reopen}>確定解除</button>}</div></Card>
    {fixedExpenseError && <div className="notice error" role="alert">{fixedExpenseError}</div>}
    {calculation.error && <div className="notice error" role="alert">月次計算を完了できません。{calculation.error} 月次確定・帳票出力は停止しています。</div>}
    {rankingRoster.error && <div className="notice error" role="alert">売上順位表：{rankingRoster.error} 名簿を保存できないため月次確定も停止しています。</div>}
    {consumptionTaxRateError && <div className="notice error" role="alert">預かり消費税：{consumptionTaxRateError}</div>}
    {expenseInputError && <div className="notice error" role="alert">経費入力：{expenseInputError}</div>}
    {adjustmentsStale && <div className="notice error" role="alert">別の操作で対象月の入力が更新されています。未保存の入力は保持しています。古い版からの上書きを防ぐため、保存・確定・出力を停止しています。<button className="button secondary mini top-gap" disabled={busy} onClick={() => { if (window.confirm("未保存の経理入力を破棄して、最新の対象月データを読み込みますか？")) setAdjustments(storedAdjustments); }}>未保存入力を破棄して最新データを表示</button></div>}
    {state?.status === "closing" && <div className="notice error">月次確定処理中です。画面を更新しても解消しない場合は、処理を行った担当者と通信状態を確認してください。</div>}
    {!closed && finalizeCheck.unresolvedDaily.length > 0 && <div className="notice error"><strong>未承認・差戻し中・店舗編集中の日次データがあるため月次確定できません。</strong><ul>{finalizeCheck.unresolvedDaily.map((row) => <li key={row.id}>{row.businessDate}：{statusLabel[row.status]}</li>)}</ul></div>}
    {monthlyCashProblems.length > 0 && <div className="notice error"><strong>現金補充・返済の未入力または前営業日との不整合があります。</strong><p>該当日を日付順に再確認してください。補充・返済額や後続日の支払実績は自動補完・変更しません。</p><ul>{monthlyCashProblems.map((issue) => <li key={issue}>{issue}</li>)}</ul></div>}
    {!closed && adjustmentsDirty && !calculationsBlocked && <div className="notice">未保存の経理入力があります。保存すると月次確定できます。</div>}
    {closed && !currentSnapshot && <div className="notice error">確定時の月次データを読み込めません。確定解除は可能ですが、先にFirebaseデータと通信状態を確認してください。</div>}
    {!closed && allLegacyBottles.length > 0 && <LegacyBottleClassifications rows={allLegacyBottles} adjustments={adjustments} setAdjustments={setAdjustments} disabled={busy || locked} onSave={save} />}
    {!closed && calculationsBlocked && <div className="notice error"><strong>旧データのボトル区分が未確定または未保存のため、自動計算を停止しています。</strong><br />すべての商品を「本指名・場内延長・対象外」から手動指定し、保存してください。</div>}
    {results?.warnings.length ? <div className="notice error"><strong>正しく算出できない項目があります。</strong><ul>{results.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul></div> : null}
    {section === "castSales" && <CastSalesExport
      results={results} month={month} beautyContext={castSalesBeautyContext}
      sourceLabel={closed ? `月次確定済み 第${state.currentSnapshotRevision}版` : "承認済みデータ（未確定）"}
      disabledReason={busy ? "処理中です。" : state?.status === "closing" ? "月次確定処理中です。"
        : adjustmentsStale ? "別の操作で月次入力が更新されています。最新データを確認してください。"
        : adjustmentsDirty ? "未保存の経理入力を保存してください。"
        : calculationsBlocked ? "ボトル区分を確認して保存してください。"
        : !results ? "出力する月次データを読み込めません。"
        : results.warnings.length || (!closed && finalizeCheck.integrityIssues.length) ? "データの警告を解消してから出力してください。"
        : !results.castSalesReports.length ? "対象月の承認済みキャスト売上がありません。" : ""}
    />}
    {section === "castSales" && <CastSalesRankingExport
      results={results} roster={rankingRoster.value} month={month}
      sourceLabel={closed ? `月次確定済み 第${state.currentSnapshotRevision}版` : "承認済みデータ（未確定）"}
      disabledReason={busy ? "処理中です。" : state?.status === "closing" ? "月次確定処理中です。"
        : adjustmentsStale ? "別の操作で月次入力が更新されています。最新データを確認してください。"
        : adjustmentsDirty ? "未保存の経理入力を保存してください。"
        : calculationsBlocked ? "ボトル区分を確認して保存してください。"
        : !results ? "出力する月次データを読み込めません。"
        : results.warnings.length || (!closed && finalizeCheck.integrityIssues.length) ? "データの警告を解消してから出力してください。"
        : rankingRoster.error}
    />}
    {section === "castRewards" && <CastReceiptExport
      rows={results?.castRewards} reports={results?.castSalesReports} casts={data.casts} month={month}
      sourceLabel={closed ? `月次確定済み 第${state.currentSnapshotRevision}版` : "承認済みデータ（未確定）"}
      disabledReason={busy ? "処理中です。" : state?.status === "closing" ? "月次確定処理中です。"
        : adjustmentsStale ? "別の操作で月次入力が更新されています。最新データを確認してください。"
        : adjustmentsDirty ? "未保存の経理入力を保存してください。"
        : calculationsBlocked ? "ボトル区分を確認して保存してください。"
        : !results ? "出力する月次データを読み込めません。"
        : results.warnings.length || (!closed && finalizeCheck.integrityIssues.length) ? "データの警告を解消してから出力してください。" : ""}
    />}
    {section === "introducers" && <IntroducerStatementExport
      results={results} month={month}
      sourceLabel={closed ? `月次確定済み 第${state.currentSnapshotRevision}版` : "承認済みデータ（未確定）"}
      disabledReason={busy ? "処理中です。" : state?.status === "closing" ? "月次確定処理中です。"
        : adjustmentsStale ? "別の操作で月次入力が更新されています。最新データを確認してください。"
        : adjustmentsDirty ? "未保存の経理入力を保存してください。"
        : calculationsBlocked ? "ボトル区分を確認して保存してください。"
        : !results ? "出力する月次データを読み込めません。"
        : results.warnings.length || (!closed && finalizeCheck.integrityIssues.length) ? "データの警告を解消してから出力してください。" : ""}
    />}
    {(section === "staffPayroll" || section === "driverPayroll") && <PayrollExport
      kind={section === "staffPayroll" ? "staff" : "driver"} input={payrollExportInput} month={month}
      sourceLabel={closed ? `月次確定済み 第${state.currentSnapshotRevision}版` : "承認済みデータ（未確定）"}
      disabledReason={busy ? "処理中です。" : state?.status === "closing" ? "月次確定処理中です。"
        : adjustmentsStale ? "別の操作で月次入力が更新されています。最新データを確認してください。"
        : adjustmentsDirty ? "未保存の経理入力を保存してください。"
        : calculationsBlocked ? "ボトル区分を確認して保存してください。"
        : !results ? "出力する月次データを読み込めません。"
        : results.warnings.length || (!closed && finalizeCheck.integrityIssues.length) ? "データの警告を解消してから出力してください。" : ""}
    />}
    {section === "expenses" && <ExpenseExport
      input={results ? { results, closings: exportClosings, adjustments: calculationAdjustments, month, snapshot: currentSnapshot } : undefined}
      month={month}
      sourceLabel={closed ? `月次確定済み 第${state.currentSnapshotRevision}版` : "承認済みデータ（未確定）"}
      disabledReason={busy ? "処理中です。" : state?.status === "closing" ? "月次確定処理中です。"
        : adjustmentsStale ? "別の操作で月次入力が更新されています。最新データを確認してください。"
        : adjustmentsDirty ? "未保存の経理入力を保存してください。"
        : calculationsBlocked ? "ボトル区分を確認して保存してください。"
        : !results ? "出力する月次データを読み込めません。"
        : results.warnings.length || (!closed && finalizeCheck.integrityIssues.length) ? "データの警告を解消してから出力してください。" : ""}
    />}
    {section === "balance" && <BalanceExport
      input={results ? { results, closings: exportClosings, adjustments: calculationAdjustments, month, snapshot: currentSnapshot, staff: data.staff, archivedStaff: data.archivedStaff } : undefined}
      month={month}
      sourceLabel={closed ? `月次確定済み 第${state.currentSnapshotRevision}版` : "承認済みデータ（未確定）"}
      disabledReason={busy ? "処理中です。" : state?.status === "closing" ? "月次確定処理中です。"
        : adjustmentsStale ? "別の操作で月次入力が更新されています。最新データを確認してください。"
        : adjustmentsDirty ? "未保存の経理入力を保存してください。"
        : calculationsBlocked ? "ボトル区分を確認して保存してください。"
        : !results ? "出力する月次データを読み込めません。"
        : results.warnings.length || (!closed && finalizeCheck.integrityIssues.length) ? "データの警告を解消してから出力してください。" : ""}
    />}
    {results && section === "castSales" && <CastSalesReports rows={results.castSalesReports} rewards={results.castRewards} month={month} />}
    {results && section === "castRewards" && <CastRewards rows={results.castRewards} reports={results.castSalesReports} disabled={busy || locked} onWithholding={(id, value) => setMap("withholdingByCast", id, value)} />}
    {results && section === "introducers" && <IntroducerPayments key={month} rows={results.introducerPayments} castRewards={results.castRewards} />}
    {results && section === "staffPayroll" && <StaffPayroll rows={results.staffPayroll} employees={results.employeePayments} disabled={busy || locked} onSales={(id, value) => setMap("staffSalesAllowance", id, value)} onBottle={(id, value) => setMap("staffBottleAllowance", id, value)} />}
    {results && section === "driverPayroll" && <DriverPayroll rows={results.driverPayroll} />}
    {results && section === "expenses" && <Expenses results={results} adjustments={adjustments} setAdjustments={setAdjustments} closings={data.closings} closed={closed} disabled={busy || locked} saveDisabled={saveDisabled} onSave={save} />}
    {results && section === "balance" && <><Balance results={results} /><MonthlyCashFunding summary={results.cashFunding} /></>}
  </div>;
}

export function CastSalesExport({ results, month, sourceLabel, disabledReason, beautyContext }: {
  beautyContext?: { closings: DailyClosing[]; casts: CastRecord[] };
  results?: Pick<MonthlyAccountingResults, "castSalesReports" | "castRewards">;
  month: string;
  sourceLabel: string;
  disabledReason: string;
}) {
  const exportingRef = useRef(false);
  const [exporting, setExporting] = useState(false);
  useUpdateDraftBusy("accounting.export.castSales", exporting);
  const [notice, setNotice] = useState<{ month: string; error: boolean; text: string }>();
  const exportAll = async () => {
    if (disabledReason || !results || exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    setNotice(undefined);
    try {
      const { createCastSalesWorkbook } = await import("@/lib/xlsx/cast-sales");
      const { downloadWorkbook } = await import("@/lib/xlsx/workbooks");
      const book = createCastSalesWorkbook(results, month, sourceLabel, beautyContext ? { beautyContext } : undefined);
      await downloadWorkbook(book, `GENESISキャスト売上_${month}.xlsx`);
      setNotice({ month, error: false, text: `${month}のキャスト売上XLSXを出力しました。` });
    } catch (error) {
      setNotice({ month, error: true, text: `XLSXを出力できませんでした。${error instanceof Error ? error.message : "もう一度お試しください。"}` });
    } finally {
      exportingRef.current = false;
      setExporting(false);
    }
  };
  return <Card title="キャスト売上XLSX" description={`${month}・${sourceLabel}。全員をキャスト別シートにまとめ、左右両方の給与欄を出力します。`}
    action={<button className="button" disabled={Boolean(disabledReason) || exporting || !results} title={disabledReason || undefined} onClick={() => void exportAll()}>{exporting ? "XLSX出力中…" : "全員分をXLSX出力"}</button>}>
    {disabledReason && <p className="muted compact-text">{disabledReason}</p>}
    {notice?.month === month && <div role="status" className={`notice${notice.error ? " error" : ""}`}>{notice.text}</div>}
  </Card>;
}

export function ExpenseExport({ input, month, sourceLabel, disabledReason }: {
  input?: ExpenseExportInput;
  month: string;
  sourceLabel: string;
  disabledReason: string;
}) {
  const exportingRef = useRef(false);
  const [exporting, setExporting] = useState(false);
  useUpdateDraftBusy("accounting.export.expenses", exporting);
  const [notice, setNotice] = useState<{ month: string; error: boolean; text: string }>();
  const validationError = useMemo(() => {
    if (disabledReason || !input) return "";
    try {
      validateExpenseExport(input);
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : "出力元データを確認してください。";
    }
  }, [disabledReason, input]);
  const blockedReason = disabledReason || validationError;
  const exportExpenses = async () => {
    if (blockedReason || !input || exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    setNotice(undefined);
    try {
      const { createMonthlyExpenseWorkbook } = await import("@/lib/xlsx/expenses");
      const { downloadWorkbook } = await import("@/lib/xlsx/workbooks");
      const book = createMonthlyExpenseWorkbook(input, sourceLabel);
      await downloadWorkbook(book, `GENESIS経費表_${month}.xlsx`);
      setNotice({ month, error: false, text: `${month}の経費表XLSXを出力しました。` });
    } catch (error) {
      setNotice({ month, error: true, text: `XLSXを出力できませんでした。${error instanceof Error ? error.message : "もう一度お試しください。"}` });
    } finally {
      exportingRef.current = false;
      setExporting(false);
    }
  };
  return <Card title="経費表XLSX" description={`${month}・${sourceLabel}。見本の経費表形式で、日次経費・固定費・給与・紹介者支払を出力します。未確定月は全営業日の現金補充・返済の確認と承認を済ませてください。`}
    action={<button className="button" disabled={Boolean(blockedReason) || exporting || !input} title={blockedReason || undefined} onClick={() => void exportExpenses()}>{exporting ? "XLSX出力中…" : "経費表をXLSX出力"}</button>}>
    {blockedReason && <p className="muted compact-text">{blockedReason}</p>}
    {notice?.month === month && <div role="status" className={`notice${notice.error ? " error" : ""}`}>{notice.text}</div>}
  </Card>;
}

export function BalanceExport({ input, month, sourceLabel, disabledReason }: {
  input?: BalanceExportInput;
  month: string;
  sourceLabel: string;
  disabledReason: string;
}) {
  const exportingRef = useRef(false);
  const [exporting, setExporting] = useState(false);
  useUpdateDraftBusy("accounting.export.balance", exporting);
  const [notice, setNotice] = useState<{ month: string; error: boolean; text: string }>();
  const validationError = useMemo(() => {
    if (disabledReason || !input) return "";
    if (input.month !== month) return "表示中の対象月と出力データが一致しません。最新データを読み込んでください。";
    try {
      buildBalanceExportReport(input);
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : "出力元データを確認してください。";
    }
  }, [disabledReason, input, month]);
  const blockedReason = disabledReason || validationError;
  const exportBalance = async () => {
    if (blockedReason || !input || input.month !== month || exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    setNotice(undefined);
    try {
      const { createMonthlyBalanceWorkbook } = await import("@/lib/xlsx/balance");
      const { downloadWorkbook } = await import("@/lib/xlsx/workbooks");
      const book = createMonthlyBalanceWorkbook(input, sourceLabel);
      await downloadWorkbook(book, `GENESIS収支表_${month}.xlsx`);
      setNotice({ month, error: false, text: `${month}の収支表XLSXを出力しました。` });
    } catch (error) {
      setNotice({ month, error: true, text: `XLSXを出力できませんでした。${error instanceof Error ? error.message : "もう一度お試しください。"}` });
    } finally {
      exportingRef.current = false;
      setExporting(false);
    }
  };
  return <Card title="収支表XLSX" description={`${month}・${sourceLabel}。月間の採用報酬方式を日別に配分し、紹介料を独立列で出力します。月額の紹介料・固定費・納品酒代・カード手数料は最後の承認済み営業日に計上します。カード入金額はExcel内で入力してください。未確定月は全営業日の現金補充・返済の確認と承認を済ませてください。`}
    action={<button className="button" disabled={Boolean(blockedReason) || exporting || !input} title={blockedReason || undefined} onClick={() => void exportBalance()}>{exporting ? "XLSX出力中…" : "収支表をXLSX出力"}</button>}>
    {blockedReason && <p className="muted compact-text">{blockedReason}</p>}
    {notice?.month === month && <div role="status" className={`notice${notice.error ? " error" : ""}`}>{notice.text}</div>}
  </Card>;
}

function LegacyBottleClassifications({ rows, adjustments, setAdjustments, disabled, onSave }: { rows: ReturnType<typeof findUnclassifiedLegacyBottles>; adjustments: MonthlyAdjustments; setAdjustments: (value: MonthlyAdjustments | ((row: MonthlyAdjustments) => MonthlyAdjustments)) => void; disabled: boolean; onSave: () => Promise<boolean> }) {
  const pending = rows.filter((row) => !adjustments.legacyBottleClassifications?.[row.sourceKey]).length;
  return <Card title="旧日次データのボトルバック区分" description="POS原本がない旧データは自動判定しません。商品ごとに必ず手動指定してください。" action={<button className="button" disabled={disabled || pending > 0} onClick={() => void onSave()}>区分を保存</button>}><Table headers={["営業日", "キャスト", "ボトル", "数量", "売上", "原価", "手動区分"]}>{rows.map((row) => <tr key={row.sourceKey}><td>{row.businessDate}</td><td>{row.castName}</td><td>{row.bottle.name}</td><td>{row.bottle.quantity}</td><td>{yen.format(row.bottle.salesAmount)}</td><td>{yen.format(row.bottle.costAmount)}</td><td><select className="input" disabled={disabled} value={adjustments.legacyBottleClassifications?.[row.sourceKey] || ""} onChange={(event) => setAdjustments((current) => ({ ...current, legacyBottleClassifications: { ...(current.legacyBottleClassifications || {}), [row.sourceKey]: event.target.value as LegacyBottleClassification } }))}><option value="">選択してください</option>{Object.entries(classificationLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></td></tr>)}</Table>{pending > 0 && <div className="notice error top-gap">未指定の商品が{pending}件あります。</div>}</Card>;
}

const businessDateLabel = (value: string) => { const [, month, day] = value.split("-").map(Number); return Number.isFinite(month) && Number.isFinite(day) ? `${month}月${day}日` : value; };
function BackBreakdown({ rows }: { rows: CastSalesBackBreakdown[] }) { return <div className="back-breakdown">{rows.map((row) => <span key={row.key}><small>{row.label}</small><strong>{yen.format(row.amount)}</strong></span>)}</div>; }
function BottleSummary({ rows }: { rows: CastSalesBottleSummary[] }) { return rows.length ? <div className="bottle-summary">{rows.map((row) => <span key={row.name}>{row.name}<small>×{row.quantity}</small></span>)}</div> : <>—</>; }

function CastInputBreakdown({ rows = [], kind, total = 0 }: { rows?: ResolvedCastAccountingInput[]; kind: CastAccountingInput["kind"]; total?: number }) {
  const inputs = rows.filter((row) => row.kind === kind);
  if (!inputs.length) return <>{yen.format(total)}</>;
  return <div className="back-breakdown">{inputs.map((row) => <span key={row.id}><small>{row.label}</small><strong>{yen.format(row.amount)}</strong></span>)}<span className="cell-total"><small>計</small><strong>{yen.format(total)}</strong></span></div>;
}

function CastRewardInputDetails({ rows, reports = [] }: { rows: CastReward[]; reports?: CastSalesReport[] }) {
  const items = rows.flatMap((cast) => (reports.find((report) => report.id === cast.id)?.totals.accountingInputs || []).map((input) => ({ castName: cast.name, input })));
  if (!items.length) return null;
  return <details className="top-gap"><summary>売上・手当・送迎代の名目別明細</summary><Table headers={["キャスト", "計上日", "区分", "名目", "金額"]}>{items.map(({ castName, input }) => <tr key={input.id}><td>{castName}</td><td>{businessDateLabel(input.businessDate)}</td><td>{{ sales: "追加売上", allowance: "追加手当", transport: "送迎代" }[input.kind]}</td><td className="wrap-cell">{input.label}</td><td>{yen.format(input.amount)}</td></tr>)}</Table></details>;
}

function CastSalesReports({ rows, rewards, month }: { rows: CastSalesReport[]; rewards: CastReward[]; month: string }) {
  const totals = rows.reduce((result, row) => ({ attendanceDays: result.attendanceDays + row.attendanceDays, sales: result.sales + row.totals.totalSales, liquorCost: result.liquorCost + row.totals.totalLiquorCost, backs: result.backs + row.totals.backTotal }), { attendanceDays: 0, sales: 0, liquorCost: 0, backs: 0 });
  if (!rows.length) return <Card title="キャスト売上" description={`${month}の承認済みキャスト売上はありません。`}><div className="notice">店舗送信データを承認すると、この画面へ反映されます。</div></Card>;
  return <div className="grid cast-sales-report"><div className="grid metrics"><Metric label="対象キャスト" value={`${rows.length}名`} /><Metric label="延べ出勤" value={`${totals.attendanceDays}日`} /><Metric label="キャスト合計売上" value={yen.format(totals.sales)} /><Metric label="バック合計" value={yen.format(totals.backs)} /></div>{rows.map((report, index) => <details className="card cast-sales-card" key={report.id} open={index === 0}><summary className="cast-sales-summary"><strong>{report.name}</strong><span>{report.totals.attendanceDays}日 / {report.totals.hours}時間</span><span>合計売上 <b>{yen.format(report.totals.totalSales)}</b></span><span>バック <b>{yen.format(report.totals.backTotal)}</b></span></summary><div className="cast-sales-content"><Table headers={["出勤日", "出勤時刻", "退勤時刻", "勤務時間", "本指名売上", "場内延長売上", "追加売上", "合計売上", "本指名酒代原価", "場内延長酒代原価", "合計酒代原価", "本指名/場内指名", "同伴", "各種バック", "ボトル銘柄", "美容室手当", "追加手当", "送迎代"]}>{report.days.map((day) => <tr key={`${report.id}-${day.businessDate}`}><td>{businessDateLabel(day.businessDate)}</td><td>{day.startTime || "—"}</td><td>{day.endTime || "—"}</td><td>{day.hours}時間</td><td>{yen.format(day.honShimeiSales)}</td><td>{yen.format(day.jonaiExtensionSales)}</td><td className="wrap-cell"><CastInputBreakdown rows={day.accountingInputs} kind="sales" total={day.additionalSales} /></td><td><strong>{yen.format(day.totalSales)}</strong></td><td>{yen.format(day.honShimeiLiquorCost)}</td><td>{yen.format(day.jonaiExtensionLiquorCost)}</td><td>{yen.format(day.totalLiquorCost)}</td><td>{day.honShimeiCount}本 / {day.banaiShimeiCount}本<br /><small>計 {day.nominationCount}本</small></td><td>{day.dohanCount}本</td><td className="wrap-cell"><BackBreakdown rows={day.backs} /><div className="cell-total">計 {yen.format(day.backTotal)}</div></td><td className="wrap-cell"><BottleSummary rows={day.bottles} /></td><td>{day.beautyAllowance > 0 ? <><StatusPill tone="good">あり</StatusPill><br />{yen.format(day.beautyAllowance)}</> : "なし"}</td><td className="wrap-cell"><CastInputBreakdown rows={day.accountingInputs} kind="allowance" total={day.additionalAllowance} /></td><td className="wrap-cell">{day.transportFee === undefined ? <span title="確定時に送迎代の日別合計が保存されていません。">内訳未保存</span> : yen.format(day.transportFee)}{(day.accountingInputs || []).filter((input) => input.kind === "transport" && input.label !== "送迎代").map((input) => <small className="muted" key={input.id}><br />{input.label}</small>)}</td></tr>)}<tr className="total-row"><td>{month} 合計<br /><strong>{report.totals.attendanceDays}日</strong></td><td>—</td><td>—</td><td>{report.totals.hours}時間</td><td>{yen.format(report.totals.honShimeiSales)}</td><td>{yen.format(report.totals.jonaiExtensionSales)}</td><td>{yen.format(report.totals.additionalSales || 0)}</td><td><strong>{yen.format(report.totals.totalSales)}</strong></td><td>{yen.format(report.totals.honShimeiLiquorCost)}</td><td>{yen.format(report.totals.jonaiExtensionLiquorCost)}</td><td>{yen.format(report.totals.totalLiquorCost)}</td><td>{report.totals.honShimeiCount}本 / {report.totals.banaiShimeiCount}本<br /><small>計 {report.totals.nominationCount}本</small></td><td>{report.totals.dohanCount}本</td><td className="wrap-cell"><BackBreakdown rows={report.totals.backs} /><div className="cell-total">計 {yen.format(report.totals.backTotal)}</div></td><td className="wrap-cell"><BottleSummary rows={report.totals.bottles} /></td><td>{report.days.filter((day) => day.beautyAllowance > 0).length}日<br />{yen.format(report.totals.beautyAllowance)}</td><td>{yen.format(report.totals.additionalAllowance || 0)}</td><td>{yen.format(report.totals.transportFee ?? rewards.find((reward) => reward.id === report.id)?.transportFee ?? 0)}</td></tr></Table></div></details>)}</div>;
}

type CastRewardsProps = { rows: CastReward[]; reports?: CastSalesReport[]; disabled: boolean; onWithholding: (id: string, value: number) => void };

export function CastRewards({ rows, reports, disabled, onWithholding }: CastRewardsProps) {
  // 現在のマスタ区分でなく、対象月の計算結果（確定月は保存値）で分類する。
  const regular = rows.filter((row) => !row.trialOnly);
  const trial = rows.filter((row) => row.trialOnly);
  return <div className="grid">
    <Card title={`在籍キャスト報酬（${regular.length}名）`} description="時給＋各種バックと売上報酬を比較し、高い方へ美容室手当・追加手当を加算します。同月に入店したキャストの体入分も、こちらにまとめています。">
      <CastRewardTable rows={regular} disabled={disabled} onWithholding={onWithholding} empty="当月の在籍キャスト報酬データはありません。" />
      <CastRewardInputDetails rows={regular} reports={reports} />
    </Card>
    <Card title={`体入キャスト報酬（${trial.length}名）`} description="当月は体入時給のみが対象のキャストです。同月に入店したキャストは在籍側に表示します。">
      <CastRewardTable rows={trial} disabled={disabled} onWithholding={onWithholding} empty="当月の体入キャスト報酬データはありません。" />
      <CastRewardInputDetails rows={trial} reports={reports} />
    </Card>
  </div>;
}

function CastRewardTable({ rows, disabled, onWithholding, empty }: CastRewardsProps & { empty: string }) {
  return <Table empty={empty} headers={["キャスト", "勤務", "基本報酬", "指名・同伴内訳", "ボトル", "ドリンク", "酒代原価", "売上報酬", "採用", "給率", "美容室", "追加手当", "総支給", "日払・立替・送迎内訳", "源泉所得税", "差引支給"]}>{rows.map((row) => <tr key={row.id}>
    <td><strong>{row.name}</strong>{row.trialOnly && <><br /><StatusPill>体入時給のみ</StatusPill></>}</td>
    <td>{row.days}日 / {row.hours}時間</td>
    <td>{yen.format(row.hourlyPay)}</td>
    <td className="wrap-cell"><div className="back-breakdown"><span><small>本指名</small><strong>{yen.format(row.honShimeiBack)}</strong></span><span><small>場内指名</small><strong>{yen.format(row.banaiShimeiBack)}</strong></span><span><small>同伴</small><strong>{yen.format(row.dohanBack)}</strong></span></div></td>
    <td>{yen.format(row.bottleBack)}</td>
    <td>{yen.format(row.drinkBack)}</td>
    <td>{yen.format(row.liquorCost)}</td>
    <td>{row.rewardRate ? `${Math.round(row.rewardRate * 100)}% / ${yen.format(row.salesReward)}` : "対象外"}{Boolean(row.additionalSales) && <><br /><small>追加売上 {yen.format(row.additionalSales || 0)}</small></>}</td>
    <td><StatusPill tone="good">{row.trialOnly ? "体入時給" : row.adoptedSystem === "salesReward" ? "売上報酬" : "時給＋バック"} {yen.format(row.adoptedReward)}</StatusPill></td>
    <td><CastPayRatio row={row} /></td>
    <td>{yen.format(row.beautyAllowance)}</td>
    <td>{yen.format(row.additionalAllowance || 0)}</td>
    <td><strong>{yen.format(row.grossPay)}</strong></td>
    <td className="wrap-cell"><div className="back-breakdown"><span><small>日払い</small><strong>{yen.format(row.dailyPayment)}</strong></span><span><small>立替</small><strong>{yen.format(row.advancePayment)}</strong></span><span><small>送迎</small><strong>{yen.format(row.transportFee)}</strong></span></div></td>
    <td>{row.trialOnly ? <MoneyInput value={row.withholding} disabled={disabled} onChange={(value) => onWithholding(row.id, value)} /> : yen.format(row.withholding)}</td>
    <td><strong>{yen.format(row.netPay)}</strong></td>
  </tr>)}</Table>;
}
function DriverPayroll({ rows }: { rows: MonthlyAccountingResults["driverPayroll"] }) { return <Card title="送迎ドライバー給与データ"><Table headers={["ドライバー", "出勤日数", "基本給与", "遠方手当", "総支給", "日払い", "差引支給"]}>{rows.map((row) => <tr key={row.id}><td>{row.name}</td><td>{row.days}日</td><td>{yen.format(row.basic)}</td><td>{yen.format(row.remote)}</td><td>{yen.format(row.gross)}</td><td>{yen.format(row.dailyPayment)}</td><td><strong>{yen.format(row.net)}</strong></td></tr>)}</Table></Card>; }

export function Expenses({ results, adjustments, setAdjustments, closings, closed = false, disabled, saveDisabled, onSave }: {
  results: MonthlyAccountingResults;
  adjustments: MonthlyAdjustmentDraft;
  setAdjustments: (value: MonthlyAdjustmentDraft | ((row: MonthlyAdjustmentDraft) => MonthlyAdjustmentDraft)) => void;
  closings: DailyClosing[];
  closed?: boolean;
  disabled: boolean;
  saveDisabled: boolean;
  onSave: () => Promise<boolean>;
}) {
  const addFixed = () => { if (!disabled) setAdjustments((row) => ({ ...row, fixedExpenses: [...row.fixedExpenses, { id: secureRandomUUID(), account: "", amount: 0 }] })); };
  return <div className="grid">
    <Card title="当月経費データ" description="店舗から送信された日次経費の集計です。">
      <Table headers={["勘定科目", "金額"]}>{Object.entries(expenseLabels).map(([key, label]) => <tr key={key}><td>{label}</td><td>{yen.format(results.expenses.byCategory[key] || 0)}</td></tr>)}</Table>
      <div className="right-total">日次経費計 <strong>{yen.format(results.expenses.dailyExpenseTotal)}</strong></div>
    </Card>
    <Card title="派遣支払"><Table headers={["区分", "金額"]}>
      <tr><td>派遣キャスト支払</td><td>{yen.format(results.expenses.dispatchCast)}</td></tr>
      <tr><td>派遣スタッフ支払</td><td>{yen.format(results.expenses.dispatchStaff)}</td></tr>
      <tr><td>派遣手数料</td><td>{yen.format(results.expenses.dispatchFee)}</td></tr>
      <tr className="total-row"><td>派遣支払計</td><td><strong>{yen.format(results.expenses.dispatchTotal)}</strong></td></tr>
    </Table></Card>
    <AccountingExpenseInputs month={adjustments.month}
      rows={closed ? results.expenses.accountingExpenseInputs || [] : adjustments.expenseInputs || []}
      closings={closings} total={results.expenses.accountingExpenseTotal} consumptionTax={results.expenses.consumptionTax}
      consumptionTaxRate={results.expenses.consumptionTaxRate ?? DEFAULT_CONSUMPTION_TAX_RATE}
      taxRateInput={closed ? String(results.expenses.consumptionTaxRate ?? DEFAULT_CONSUMPTION_TAX_RATE) : adjustments.consumptionTaxRateInput ?? String(adjustments.consumptionTaxRate ?? DEFAULT_CONSUMPTION_TAX_RATE)}
      taxRateError={closed ? "" : consumptionTaxRateDraftError(adjustments)}
      onTaxRateChange={(text) => { if (!disabled && !closed) setAdjustments((row) => changeConsumptionTaxRateDraft(row, text)); }}
      disabled={disabled} saveDisabled={saveDisabled} onSave={onSave} onChange={(update) => setAdjustments((row) => ({ ...row, expenseInputs: update(row.expenseInputs || []) }))} />
    <Card title="固定経費・月締め調整" description="科目を選択して金額を入力します。保存時は編集中の経理入力をまとめて保存します。" action={<div className="actions">
      <button type="button" className="button secondary" disabled={disabled} onClick={addFixed}>固定経費を追加</button>
      <button type="button" className="button" disabled={disabled || saveDisabled} onClick={() => { if (!disabled && !saveDisabled) void onSave(); }}>固定経費を保存</button>
    </div>}>
      <div className="stack">{adjustments.fixedExpenses.map((row) => <div className="grid form-row" key={row.id}>
        <Field label="科目"><select className="input" disabled={disabled} value={row.account} onChange={(event) => { if (!disabled) setAdjustments((value) => ({ ...value, fixedExpenses: value.fixedExpenses.map((item) => item.id === row.id ? { ...item, account: event.target.value } : item) })); }}>
          <option value="">科目を選択してください</option>
          {FIXED_EXPENSE_ACCOUNTS.map((account) => <option key={account} value={account}>{account}</option>)}
          {row.account && !FIXED_EXPENSE_ACCOUNTS.includes(row.account) && <option value={row.account}>{row.account}（既存科目）</option>}
        </select></Field>
        <Field label="金額"><MoneyInput value={row.amount} disabled={disabled} onChange={(amount) => setAdjustments((value) => ({ ...value, fixedExpenses: value.fixedExpenses.map((item) => item.id === row.id ? { ...item, amount } : item) }))} /></Field>
        {!disabled && <button className="button danger compact" onClick={() => setAdjustments((value) => ({ ...value, fixedExpenses: value.fixedExpenses.filter((item) => item.id !== row.id) }))}>削除</button>}
      </div>)}</div>
      <div className="grid two top-gap">
        <Field label="酒代納品書分（月締め後は確定解除して修正）"><MoneyInput value={results.expenses.liquorDelivery} disabled={disabled} onChange={(value) => setAdjustments((row) => ({ ...row, liquorDeliveryAmount: value }))} /></Field>
        <Field label="カード決済手数料"><MoneyInput value={adjustments.cardFee} disabled={disabled} onChange={(value) => setAdjustments((row) => ({ ...row, cardFee: value }))} /></Field>
      </div>
      <div className="right-total">経費総合計 <strong>{yen.format(results.expenses.total)}</strong></div>
    </Card>
  </div>;
}
function Balance({ results }: { results: MonthlyAccountingResults }) { return <div className="grid"><div className="grid metrics"><Metric label="現金売上" value={yen.format(results.sales.cash)} /><Metric label="カード売上" value={yen.format(results.sales.card)} /><Metric label="合計売上" value={yen.format(results.sales.total)} /><Metric label="収支" value={yen.format(results.balance.profit)} /></div><Card title="収支データ"><Table headers={["区分", "金額"]}><tr><td>現金売上</td><td>{yen.format(results.sales.cash)}</td></tr><tr><td>カード売上</td><td>{yen.format(results.sales.card)}</td></tr><tr className="total-row"><td>合計売上</td><td><strong>{yen.format(results.sales.total)}</strong></td></tr><tr><td>キャスト報酬</td><td>− {yen.format(results.balance.cast)}</td></tr><tr><td>紹介者支払</td><td>− {yen.format(results.balance.introducer)}</td></tr><tr><td>スタッフ給与</td><td>− {yen.format(results.balance.staff)}</td></tr><tr><td>送迎ドライバー給与</td><td>− {yen.format(results.balance.driver)}</td></tr><tr><td>経費・派遣支払</td><td>− {yen.format(results.balance.expenses)}</td></tr><tr className="total-row"><td>総支出</td><td><strong>− {yen.format(results.balance.totalCosts)}</strong></td></tr><tr className="total-row"><td><strong>収支</strong></td><td><strong>{yen.format(results.balance.profit)}</strong></td></tr></Table>{results.warnings.length === 0 && <div className="notice success top-gap">すべての承認済みデータから収支を算出しました。</div>}</Card></div>; }

function parseConsumptionTaxRateInput(text: string) {
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new Error("税率は0～100％の範囲で、小数第2位まで入力してください。");
  return validateConsumptionTaxRate(Number(text));
}
function consumptionTaxRateDraftError(value: MonthlyAdjustmentDraft) {
  try {
    if (value.consumptionTaxRateInput !== undefined) parseConsumptionTaxRateInput(value.consumptionTaxRateInput);
    else validateConsumptionTaxRate(value.consumptionTaxRate);
    return "";
  } catch (error) { return error instanceof Error ? error.message : "税率を確認してください。"; }
}
function changeConsumptionTaxRateDraft(value: MonthlyAdjustmentDraft, text: string): MonthlyAdjustmentDraft {
  // 2.01を入力する途中の「2.0」も保持し、再描画で「2」へ縮めない。
  try { return { ...value, consumptionTaxRateInput: text, consumptionTaxRate: parseConsumptionTaxRateInput(text) }; }
  catch { return { ...value, consumptionTaxRateInput: text }; }
}
function monthlyAdjustmentsForCalculation(value: MonthlyAdjustmentDraft): MonthlyAdjustments {
  const { consumptionTaxRateInput, ...stored } = value;
  if (consumptionTaxRateInput !== undefined) {
    try { stored.consumptionTaxRate = parseConsumptionTaxRateInput(consumptionTaxRateInput); }
    catch { /* 未完成の入力は警告と保存停止で扱い、表示計算は最後の有効税率を保つ。 */ }
  }
  return stored;
}
function mapSignature(value: Record<string, unknown> | undefined) { return JSON.stringify(Object.entries(value || {}).sort(([left], [right]) => left.localeCompare(right))); }
function classificationSignature(value: MonthlyAdjustments) { return mapSignature(value.legacyBottleClassifications); }
export function adjustmentSignature(value: MonthlyAdjustmentDraft) { return JSON.stringify({ withholdingByCast: mapSignature(value.withholdingByCast), staffSalesAllowance: mapSignature(value.staffSalesAllowance), staffBottleAllowance: mapSignature(value.staffBottleAllowance), driverRemoteAllowance: mapSignature(value.driverRemoteAllowance), fixedExpenses: value.fixedExpenses, liquorDeliveryAmount: value.liquorDeliveryAmount, cardFee: value.cardFee, consumptionTaxRate: monthlyAdjustmentsForCalculation(value).consumptionTaxRate ?? DEFAULT_CONSUMPTION_TAX_RATE, consumptionTaxRateInput: consumptionTaxRateDraftError(value) ? value.consumptionTaxRateInput : undefined, legacyBottleClassifications: classificationSignature(value), castInputs: value.castInputs || [], expenseInputs: [...(value.expenseInputs || [])].sort((left, right) => left.id.localeCompare(right.id)) }); }
function blankAdjustments(month: string, stored?: MonthlyAdjustments): MonthlyAdjustments { return normalizeMonthlyAdjustments(stored || { month, withholdingByCast: {}, staffSalesAllowance: {}, staffBottleAllowance: {}, driverRemoteAllowance: {}, fixedExpenses: [], cardFee: 0, legacyBottleClassifications: {}, revision: 0 }); }
function Metric({ label, value }: { label: string; value: string }) { return <div className="card metric-card"><small>{label}</small><strong>{value}</strong></div>; }
