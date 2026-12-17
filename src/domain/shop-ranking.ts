import { isCastMonth } from "./cast-monthly";
import { buildCastSalesRanking, buildCastSalesRankingRoster, type CastSalesRanking } from "./cast-sales-ranking";
import { normalizeMonthlyAdjustments } from "./gms";
import { calculateMonthlyAccounting, canFinalizeMonthlyAccounting, type AccountingWorkspaceData } from "./month-accounting";

export type ShopRankingData =
  | { month: string; status: "open" | "closed"; ranking: CastSalesRanking }
  | { month: string; status: "closing" | "unavailable"; ranking?: never };

/** 店舗へ返すのは検証済みの順位表だけ。報酬・日次原本・経理の警告文は返さない。 */
export function shopRanking(data: AccountingWorkspaceData, month: string): ShopRankingData {
  if (typeof month !== "string" || !isCastMonth(month)) return { month: "", status: "unavailable" };
  const unavailable = { month, status: "unavailable" } as const;
  try {
    const state = data.monthStates.find((row) => row.month === month);
    if (state?.status === "closing") return { month, status: "closing" };
    if (state?.status === "closed") {
      const snapshot = data.monthSnapshots.find((row) => row.month === month && row.revision === state.currentSnapshotRevision);
      if (!snapshot || snapshot.warnings.length) return unavailable;
      return { month, status: "closed", ranking: buildCastSalesRanking(snapshot, month, snapshot.castSalesRankingRoster) };
    }
    if (state && state.status !== "open") return unavailable;
    const adjustments = normalizeMonthlyAdjustments(data.adjustments.find((row) => row.month === month) ?? {
      month, withholdingByCast: {}, staffSalesAllowance: {}, staffBottleAllowance: {}, driverRemoteAllowance: {},
      fixedExpenses: [], cardFee: 0, revision: 0,
    });
    // 経理の順位表と同じく未分類・整合性エラー・月次の警告があれば出力を止める。
    if (!canFinalizeMonthlyAccounting(data, month, adjustments, false).allowed) return unavailable;
    const results = calculateMonthlyAccounting(data, month, adjustments, data.introducerEntryEvents);
    if (results.warnings.length) return unavailable;
    const roster = buildCastSalesRankingRoster(results, [...data.casts, ...data.archivedCasts], month);
    return { month, status: "open", ranking: buildCastSalesRanking(results, month, roster) };
  } catch {
    return unavailable;
  }
}
