import type { CastRecord, StaffRecord } from "./gms";
import { sha256Hex } from "../lib/crypto-compat";

type TrialKind = "cast" | "staff";
type Person = CastRecord | StaffRecord;

/** 店舗と共通フォームの双方で、当月・当日までの同名記録だけを照合する。 */
export function trialNameIds(people: readonly Person[], name: string, date: string): string[] {
  const month = date.slice(0, 7);
  const target = name.trim();
  return people.filter((row) => row.status === "trial" && !row.deletedAt && row.name?.trim() === target
    && row.trialDate?.startsWith(month) && row.trialDate <= date).map((row) => row.id).sort();
}

/** 同名の別人を確認した時点の識別子。店舗端末に既存の個人IDや一覧は返さない。 */
export function trialConfirmation(kind: TrialKind, name: string, date: string, ids: readonly string[]) {
  return sha256Hex(JSON.stringify(["confirm", kind, date, name.trim(), ids]));
}

export const trialConflict = "同名の体入記録が別の端末で更新されています。最新データを読み込んでから体入登録を確認してください。";

/**
 * 同じ登録を同時に始めた端末同士で、同じマスタ1件に対して作成専用の
 * トランザクションを行う。別人の確認後は先行者のIDも含むため別のIDになる。
 * 削除・改名・日付変更後の旧IDも、過去の日次から参照されるので再利用しない。
 */
export async function newTrialId(kind: TrialKind, name: string, date: string, people: readonly Person[], knownIds: readonly string[]) {
  const current = trialNameIds(people, name, date);
  if (current.length !== knownIds.length || current.some((id, i) => id !== knownIds[i])) throw new Error(trialConflict);
  const used = new Set(people.map((row) => row.id));
  let occupied = "";
  for (;;) {
    const hash = await sha256Hex(JSON.stringify(["new-trial", kind, date, name.trim(), current, occupied]));
    const id = kind + "_" + hash.slice(0, 32);
    if (!used.has(id)) return id;
    occupied = id;
  }
}
