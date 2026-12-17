"use client";

import { useRef, useState } from "react";
import type { User } from "firebase/auth";
import { hoursBetweenQuarter, type WorkspaceData } from "@/domain/gms";
import { castIntroducerForDisplay } from "@/domain/cast-monthly";
import { hasTrialDay } from "@/domain/trial-days";
import { saveCast, saveStaff, updateTrialDay } from "@/lib/firebase/repository";
import { Field, Modal, MoneyInput, yen } from "./ui";
import { findRepeatTrials, trialHistory, type TrialPerson } from "./trial-history";
import { useRecoverableState } from "./update-drafts";

type Target = { id: string; name: string };
type Props = {
  kind: "cast" | "staff";
  businessDate: string;
  data: WorkspaceData;
  user: User;
  busy: boolean;
  run: (action: () => Promise<unknown>, message: string) => Promise<boolean>;
  targets?: Target[];
  onRegistered: (result: { id: string; name: string; rate: number; sourceId?: string; startTime?: string; endTime?: string }) => void;
};
type Draft = {
  mode: "new" | "repeat";
  target?: Target;
  name: string;
  legalName: string;
  note: string;
  introducerId: string;
  rate: number;
  startTime: string;
  endTime: string;
  search?: string;
  chosen?: { id: string; updatedAt: string };
};

export function TrialRegistration(props: Props) {
  return <RegistrationForDay key={props.kind + props.businessDate} {...props} />;
}

function RegistrationForDay({ kind, businessDate: date, data, user, busy, run, targets = [], onRegistered }: Props) {
  const cast = kind === "cast";
  const label = cast ? "キャスト" : "スタッフ";
  const month = date.slice(0, 7);
  const [targetId, setTargetId] = useState("");
  const [draft, setDraft] = useRecoverableState<Draft | null>(`store.trial.${kind}.${date}`, null);
  const submitting = useRef(false);
  const [error, setError] = useState("");
  const target = targets.length === 1 ? targets[0] : targets.find((item) => item.id === targetId);
  const people = cast ? data.casts : data.staff;
  const searching = draft?.mode === "repeat";
  const matches = searching && draft.search && (!cast || draft.search === draft.target?.name)
    ? findRepeatTrials(people, draft.search, date) : [];
  const chosen = matches.find((p) => p.id === draft?.chosen?.id && p.updatedAt === draft?.chosen?.updatedAt);
  const staleTarget = cast && draft && !targets.some((t) => t.id === draft.target?.id && t.name === draft.target.name);
  const begin = (mode: Draft["mode"]) => {
    if (busy || (cast && !target)) return;
    setError("");
    setDraft({ mode, target, name: mode === "new" && target ? target.name : "", legalName: "", note: "",
      introducerId: "", rate: 0, startTime: "20:00", endTime: "02:00" });
  };
  const change = (patch: Partial<Draft>) => {
    setDraft((old) => old ? { ...old, ...patch } : null);
    setError("");
  };
  const previous = (person: TrialPerson) => trialHistory(person, data.closings).filter((day) => day.date < date).at(-1);
  const choose = (person: TrialPerson) => {
    change({ chosen: { id: person.id, updatedAt: person.updatedAt }, rate: previous(person)?.rate ?? 0 });
  };
  const search = () => {
    if (!draft || busy) return;
    change({ search: draft.name.trim(), chosen: undefined, rate: 0 });
  };
  const save = async () => {
    if (!draft || busy || staleTarget || submitting.current) return;
    const name = draft.name.trim();
    const { rate, startTime, endTime } = draft;
    if (!name || (cast && name !== draft.target?.name)) return setError("対象の名前を確認してください。");
    if (searching && (!chosen || chosen.name !== name)) return setError("もう一度検索して本人を選択してください。");
    if (!searching && cast && !draft.legalName.trim()) return setError("本名を入力してください。");
    if (!Number.isSafeInteger(rate) || rate <= 0) return setError("体入時給は1円以上の整数を入力してください。");
    if (!cast && (![startTime, endTime].every((time) => /^([01]\d|2[0-3]):[0-5]\d$/.test(time))
      || hoursBetweenQuarter(startTime, endTime) <= 0)) return setError("出勤時刻と退勤時刻を確認してください。");
    if (!searching && people.some((p) => p.status === "trial" && !p.deletedAt && p.name === name
      && p.trialDate?.startsWith(month) && (p.trialDate <= date || hasTrialDay(p, date)))) {
      if (!window.confirm(`今月は同名の体入記録があります。同じ方の再体入は「2回目以降の${label}を検索」から登録してください。\n別人として「${name}」を新規登録しますか？`)) return;
    }
    submitting.current = true;
    try {
      let id = "";
      const ok = await run(async () => {
        try {
          if (chosen) {
            await updateTrialDay(kind, chosen, date, rate, "add", user);
            id = chosen.id;
          } else {
            const fields = { name, status: "trial" as const, trialDate: date, trialHourlyRate: rate, note: draft.note.trim() };
            id = cast
              ? await saveCast({ ...fields, legalName: draft.legalName.trim(), introducerId: draft.introducerId || undefined, hourlyRates: {} }, user, month, date)
              : await saveStaff(fields, user, date);
          }
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : "登録に失敗しました。入力内容を確認してください。");
          throw reason;
        }
      }, `${date} の体入${label}「${name}」を登録しました。`);
      if (!ok || !id) {
        setError((current) => current || "登録結果を確認できません。再登録せず、画面上部の案内を確認してください。");
        return;
      }
      setDraft(null);
      setTargetId("");
      onRegistered({ id, name, rate, ...(cast ? { sourceId: draft.target?.id } : { startTime, endTime }) });
    } finally {
      submitting.current = false;
    }
  };
  if (cast && !targets.length) return null;
  const canRegister = !busy && (!cast || Boolean(target));
  const showDetails = draft && (!searching || chosen);
  return <section className="trial-registration">
    <h3>体入{label}登録</h3>
    <div className="actions">
      {cast && (targets.length === 1 ? <strong>{target?.name}</strong> : <Field label="未照合の体入キャスト">
        <select className="input" value={target?.id || ""} disabled={busy} onChange={(e) => setTargetId(e.target.value)}>
          <option value="">対象を選択</option>
          {targets.map((row, index) => <option value={row.id} key={row.id}>{index + 1}. {row.name}{targets.some((other) => row.id !== other.id && row.name === other.name) ? `（POS ID: ${row.id}）` : ""}</option>)}
        </select>
      </Field>)}
      <button type="button" className="button" disabled={!canRegister} onClick={() => begin("new")}>新規体入{label}を登録</button>
      <button type="button" className="button secondary" disabled={!canRegister} onClick={() => begin("repeat")}>2回目以降の{label}を検索</button>
    </div>
    {draft && <Modal title={searching ? `2回目以降の${label}を検索` : `体入${label}登録`} disabled={busy} onClose={() => setDraft(null)}>
      <form className="stack" onSubmit={(event) => { event.preventDefault(); if (searching && !chosen) search(); else void save(); }}>
        <div className="trial-context"><span>体入日 <strong>{date}</strong></span>{draft.target && <span>POS名 <strong>{draft.target.name}</strong></span>}</div>
        {staleTarget && <div role="alert" className="notice error">未照合の対象が変わりました。閉じて選択し直してください。</div>}
        {searching ? <>
          <div className="trial-search">
            <Field label={cast ? "キャスト名" : "スタッフ名"}><input type="search" className="input" required autoComplete="off"
              placeholder="名前を完全一致で検索" value={draft.name} onChange={(e) => change({ name: e.target.value, search: undefined, chosen: undefined, rate: 0 })}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); search(); } }} /></Field>
            <button type="button" className="button secondary" disabled={!draft.name.trim()} onClick={search}>検索</button>
          </div>
          {draft.search && !matches.length && <p role="status" className="notice">{cast && draft.search !== draft.target?.name
            ? "POS名と一致するキャスト名を入力してください。" : `${month}月度に、再体入を登録できる同名の${label}はいません。`}</p>}
          {matches.length > 0 && <div className="trial-matches">{matches.map((row) => {
            const prev = previous(row);
            const intro = "legalName" in row ? castIntroducerForDisplay(row, month, data) : undefined;
            return <label key={row.id} className="trial-match">
              <input type="radio" name="trial-person" checked={chosen?.id === row.id} onChange={() => choose(row)} />
              <span><strong>{row.name}</strong>{"legalName" in row && <>　{row.legalName}</>}
                <small>前回 {prev?.date}　体入時給 {yen.format(prev?.rate || 0)}</small>
                {"legalName" in row && <small>紹介者 {intro?.name || "なし"}</small>}
                {row.note && <small>{row.note}</small>}{matches.length > 1 && <small>識別ID {row.id}</small>}
              </span>
            </label>;
          })}</div>}
          {draft.chosen && !chosen && <p role="alert" className="notice error">登録内容が更新されました。もう一度本人を確認してください。</p>}
        </> : <>
          <div className="grid two"><Field label={cast ? "キャスト名" : "名前"}><input className="input" required readOnly={cast} value={draft.name} onChange={(e) => change({ name: e.target.value })} /></Field>
            {cast && <Field label="本名"><input className="input" required value={draft.legalName} onChange={(e) => change({ legalName: e.target.value })} /></Field>}
          </div>
          {cast && <Field label="紹介者"><select className="input" value={draft.introducerId} onChange={(e) => change({ introducerId: e.target.value })}>
            <option value="">紹介者なし</option>{data.introducers.map((intro) => <option key={intro.id} value={intro.id}>{intro.name}</option>)}
          </select></Field>}
          <Field label="備考"><textarea className="input" rows={2} value={draft.note} onChange={(e) => change({ note: e.target.value })} /></Field>
        </>}
        {showDetails && <>
          <Field label="今回の体入時給"><MoneyInput min={1} value={draft.rate} onChange={(rate) => change({ rate })} /></Field>
          {!cast && <div className="grid two"><Field label="出勤時刻"><input type="time" className="input" required value={draft.startTime} onChange={(e) => change({ startTime: e.target.value })} /></Field>
            <Field label="退勤時刻"><input type="time" className="input" required value={draft.endTime} onChange={(e) => change({ endTime: e.target.value })} /></Field></div>}
          <p className="muted compact-text">登録すると共通フォームにも保存されます。{cast ? "選択したPOS行に照合します。" : "当日の出勤者に追加します。"}</p>
          {chosen && <label className="trial-confirm" key={chosen.id + chosen.updatedAt}><input type="checkbox" required />「{chosen.name}」本人で間違いありません</label>}
        </>}
        {error && <div className="notice error" role="alert">{error}</div>}
        <div className="actions">{showDetails && <button type="submit" className="button" disabled={busy || Boolean(staleTarget)}>この営業日に登録</button>}
          <button type="button" className="button secondary" disabled={busy} onClick={() => setDraft(null)}>取消</button></div>
      </form>
    </Modal>}
  </section>;
}
