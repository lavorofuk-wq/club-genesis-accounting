"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { MonthlyAccountingResults } from "@/domain/month-accounting";
import { buildCastSalesRanking, filterCastSalesRanking, type CastSalesRanking, type CastSalesRankingRoster } from "@/domain/cast-sales-ranking";
import { Card, Field, Modal, yen } from "./ui";
import { useUpdateDraftBusy } from "./update-drafts";

type Selection = { month: string; excludedIds: string[]; open: boolean; query: string };
const emptySelection = (month: string): Selection => ({ month, excludedIds: [], open: false, query: "" });

export function CastSalesRankingExport({ results, roster, preparedRanking, month, sourceLabel, disabledReason }: {
  results?: Pick<MonthlyAccountingResults, "castSalesReports" | "castRewards">;
  roster?: CastSalesRankingRoster;
  preparedRanking?: CastSalesRanking;
  month: string;
  sourceLabel: string;
  disabledReason: string;
}) {
  const [selection, setSelection] = useState<Selection>(() => emptySelection(month));
  // 月変更の最初の描画から除外を解除し、元の月へ戻っても復元しない。
  const selected = selection.month === month ? selection : emptySelection(month);
  if (selection.month !== month) setSelection(selected);
  const excludedSignature = JSON.stringify(selected.excludedIds);
  const exportingRef = useRef(false);
  const active = useRef(true);
  const revision = useRef(0);
  // クリックの有効性は表示内容だけで判定する。StrictModeのeffect再実行とは分離する。
  const contextRevision = useRef(0);
  const current = useRef({ results, roster, preparedRanking, month, sourceLabel, disabledReason, excludedSignature });
  const previous = current.current;
  if (previous.results !== results || previous.roster !== roster || previous.preparedRanking !== preparedRanking || previous.month !== month
    || previous.sourceLabel !== sourceLabel || previous.disabledReason !== disabledReason
    || previous.excludedSignature !== excludedSignature) { revision.current += 1; contextRevision.current += 1; }
  current.current = { results, roster, preparedRanking, month, sourceLabel, disabledReason, excludedSignature };
  const renderContextRevision = contextRevision.current;
  const [exporting, setExporting] = useState(false);
  const [notice, setNotice] = useState<{ month: string; error: boolean; text: string }>();
  useUpdateDraftBusy("accounting.export.castSalesRanking", exporting);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; revision.current += 1; };
  }, []);
  const validation = useMemo(() => {
    if (disabledReason) return { error: disabledReason };
    try {
      const ranking = preparedRanking ?? (results && buildCastSalesRanking(results, month, roster));
      if (!ranking) return { error: "出力する月次データを読み込めません。" };
      if (!ranking.rows.length) return { ranking, error: "売上順位表に出力する在籍キャストがいません。" };
      return { ranking, error: "" };
    } catch (error) {
      return { error: !preparedRanking && error instanceof Error ? error.message : "売上データ・在籍者名簿を確認してください。" };
    }
  }, [results, roster, preparedRanking, month, disabledReason]);
  const filtered = useMemo(() => validation.ranking ? filterCastSalesRanking(validation.ranking, selected.excludedIds) : undefined,
    [validation.ranking, selected.excludedIds]);
  const exportError = validation.error || (filtered && !filtered.rows.length ? "出力するキャストがいません。除外するキャストの選択を確認してください。" : "");
  const excludedCount = validation.ranking ? validation.ranking.rows.length - (filtered?.rows.length || 0) : 0;
  const duplicateNames = useMemo(() => {
    const names = new Set<string>(), duplicates = new Set<string>();
    for (const row of validation.ranking?.rows || []) {
      const name = row.name.normalize("NFKC");
      if (names.has(name)) duplicates.add(name); else names.add(name);
    }
    return duplicates;
  }, [validation.ranking]);
  const changeExcluded = (id?: string) => {
    if (exportingRef.current || validation.error || !validation.ranking) return;
    if (id !== undefined && !validation.ranking.rows.some((row) => row.id === id)) return;
    const excludedIds = id === undefined ? [] : selected.excludedIds.includes(id)
      ? selected.excludedIds.filter((value) => value !== id) : [...selected.excludedIds, id];
    revision.current += 1;
    contextRevision.current += 1;
    setSelection({ ...selected, excludedIds });
    setNotice(undefined);
  };

  const exportRanking = async (format: "xlsx" | "pdf") => {
    if (exportError || !filtered || !active.current || exportingRef.current || contextRevision.current !== renderContextRevision) return;
    exportingRef.current = true;
    setExporting(true);
    setNotice(undefined);
    const exportRevision = revision.current;
    const ensureCurrent = () => {
      if (!active.current) throw new Error("画面を閉じたため出力を中止しました。");
      if (revision.current !== exportRevision) {
        throw new Error("出力中に対象月・売上データまたは名簿が更新されたか、除外するキャストの選択が変わりました。表示内容を確認して再度出力してください。");
      }
    };
    try {
      if (format === "xlsx") {
        const [{ createCastSalesRankingWorkbook }, { downloadReceiptFile }] = await Promise.all([
          import("@/lib/xlsx/cast-sales-ranking"), import("@/lib/xlsx/receipt-template"),
        ]);
        ensureCurrent();
        const book = await createCastSalesRankingWorkbook(filtered, month);
        ensureCurrent();
        const buffer = await book.xlsx.writeBuffer();
        ensureCurrent();
        downloadReceiptFile(new Uint8Array(buffer), `GENESIS売上順位表_${month}.xlsx`);
      } else {
        const [{ createCastSalesRankingPdf }, { downloadRankingPdf }] = await Promise.all([
          import("@/lib/pdf/cast-sales-ranking"), import("@/lib/pdf/download"),
        ]);
        ensureCurrent();
        const bytes = await createCastSalesRankingPdf(filtered, month, ensureCurrent);
        ensureCurrent();
        downloadRankingPdf(bytes, `GENESIS売上順位表_${month}.pdf`);
      }
      if (active.current) setNotice({ month, error: false, text: `${month}の売上順位表を${filtered.rows.length}名分出力しました。` });
    } catch (error) {
      if (active.current) setNotice({ month, error: true, text: `売上順位表を出力できませんでした。${!preparedRanking && error instanceof Error ? error.message : "もう一度お試しください。"}` });
    } finally {
      exportingRef.current = false;
      if (active.current) setExporting(false);
    }
  };

  return <Card title="売上順位表" description={`${month}・${sourceLabel}。本指名売上＋場内延長売上＋追加売上（酒代原価控除前）の高い順に出力します。同額は同順位とし、次の順位を飛ばします（1位・1位・3位）。`}
    action={<div className="actions"><button type="button" className="button" disabled={Boolean(exportError) || exporting} title={exportError || undefined} onClick={() => void exportRanking("xlsx")}>{exporting ? "売上順位表出力中…" : "売上順位表をXLSX出力"}</button><button type="button" className="button secondary" disabled={Boolean(exportError) || exporting} title={exportError || undefined} onClick={() => void exportRanking("pdf")}>売上順位表をPDF出力</button></div>}>
    <p className="muted compact-text">対象月に在籍していたキャストを対象に、出勤0回・売上0円の人も掲載します。退店キャストも対象月に在籍していれば売上0円で掲載し、体入のみのキャストは含めません。確定済み月は確定時の保存データを使用します。</p>
    <div className="actions top-gap"><button type="button" className="button secondary" disabled={Boolean(validation.error) || exporting} onClick={() => { if (!validation.error && !exportingRef.current) setSelection({ ...selected, open: true, query: "" }); }}>除外するキャストを選択</button>{validation.ranking && <span>出力 {filtered?.rows.length || 0}名 ／ 除外 {excludedCount}名</span>}</div>
    <p className="muted compact-text">除外はPDF・XLSXに共通で適用し、掲載者だけで順位を付け直します。選択はこの画面内だけで保持し、月変更・再読込で解除します。</p>
    {validation.ranking?.rosterMissing && <p className="notice">出勤0回の在籍者名簿は未保存です。保存済みの出勤者のみを出力します。</p>}
    {exportError && <p className="muted compact-text">{exportError}</p>}
    {notice?.month === month && <div role="status" className={`notice${notice.error ? " error" : ""}`}>{notice.text}</div>}
    {selected.open && <Modal title="順位表から除外するキャスト" disabled={exporting} onClose={() => { if (!exportingRef.current) setSelection({ ...selected, open: false }); }}>
      <p className="muted compact-text">チェックしたキャストを出力ファイルから除外します。売上・報酬のデータは変更しません。</p>
      <Field label="キャスト名で検索"><input className="input" type="search" value={selected.query} disabled={exporting} onChange={(event) => { if (!exportingRef.current) setSelection({ ...selected, query: event.target.value }); }} /></Field>
      <div className="ranking-exclusion-list">{validation.ranking?.rows.filter((row) => row.name.normalize("NFKC").includes(selected.query.normalize("NFKC"))).map((row) =>
        <label className="ranking-exclusion-row" key={row.id}>
          <input type="checkbox" checked={selected.excludedIds.includes(row.id)} disabled={exporting || Boolean(validation.error)} data-cast-id={row.id} onChange={() => changeExcluded(row.id)} />
          <span><strong>{row.name}</strong><small>元 {row.rank}位 ／ 売上 {yen.format(row.totalSales)}</small>{duplicateNames.has(row.name.normalize("NFKC")) && <small>識別ID: {row.id}</small>}</span>
          <span className="muted">{selected.excludedIds.includes(row.id) ? "除外" : "掲載"}</span>
        </label>)}</div>
      {validation.error && <p className="notice error">{validation.error}</p>}
      <div className="actions top-gap"><button type="button" className="button" disabled={exporting} onClick={() => { if (!exportingRef.current) setSelection({ ...selected, open: false }); }}>選択を完了</button><button type="button" className="button secondary" disabled={exporting || !excludedCount || Boolean(validation.error)} onClick={() => changeExcluded()}>除外をすべて解除</button><span>出力 {filtered?.rows.length || 0}名 ／ 除外 {excludedCount}名</span></div>
    </Modal>}
  </Card>;
}
