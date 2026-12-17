"use client";

import { useEffect, useState } from "react";
import { isCastMonth } from "@/domain/cast-monthly";
import type { ShopRankingData } from "@/domain/shop-ranking";
import { shopRequest } from "@/lib/shop-client";
import { CastSalesRankingExport } from "./cast-sales-ranking-export";
import { Card, currentMonth, Field } from "./ui";

export function ShopRanking({ busy }: { busy: boolean }) {
  const [month, setMonth] = useState(currentMonth);
  const [refresh, setRefresh] = useState(0);
  const valid = isCastMonth(month);
  return <div className="grid">
    <Card>
      <div className="month-toolbar">
        <Field label="対象月"><input className="input" type="month" value={month} disabled={busy} onChange={(event) => setMonth(event.target.value)} /></Field>
        <button type="button" className="button secondary" disabled={!valid || busy} onClick={() => setRefresh((count) => count + 1)}>再読込</button>
      </div>
    </Card>
    {!valid || busy
      ? <Card title="売上順位表"><p role="status">{busy ? "処理中です。" : "対象月を選んでください。"}</p></Card>
      : <MonthlyRanking key={`${month}:${refresh}`} month={month} />}
  </div>;
}

function MonthlyRanking({ month }: { month: string }) {
  const [data, setData] = useState<ShopRankingData>();
  useEffect(() => {
    let active = true;
    const failed = () => { if (active) setData({ month, status: "unavailable" }); };
    shopRequest<ShopRankingData>("ranking", { month }).then((response) => {
      if (!active) return;
      if (response?.month !== month) return failed();
      setData(response);
    }).catch(failed);
    return () => { active = false; };
  }, [month]);
  if (!data) return <Card title="売上順位表"><p role="status">順位表を読み込んでいます。</p></Card>;
  if (data.status === "closing") return <Card title="売上順位表"><p role="status">月次確定処理中です。完了後に再読込してください。</p></Card>;
  if ((data.status !== "open" && data.status !== "closed") || !Array.isArray(data.ranking?.rows)) {
    return <Card title="売上順位表"><p className="notice error" role="alert">順位表を取得できませんでした。再読込しても解決しない場合は経理に確認してください。</p></Card>;
  }
  return <CastSalesRankingExport preparedRanking={data.ranking} month={month} disabledReason=""
    sourceLabel={data.status === "closed" ? "月次確定済み" : "承認済みデータ（未確定）"} />;
}
