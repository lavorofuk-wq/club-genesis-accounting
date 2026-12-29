import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "firebase/auth";

const memory = vi.hoisted(() => {
  const root: Record<string, unknown> = {};
  const read = (path: string): unknown => path.split("/").filter(Boolean)
    .reduce<unknown>((value, key) => value && typeof value === "object"
      ? (value as Record<string, unknown>)[key] : undefined, root) ?? null;
  const write = (path: string, value: unknown) => {
    const keys = path.split("/").filter(Boolean);
    let parent = root;
    for (const key of keys.slice(0, -1)) {
      parent[key] ??= {};
      parent = parent[key] as Record<string, unknown>;
    }
    if (value === null) delete parent[keys.at(-1)!];
    else parent[keys.at(-1)!] = structuredClone(value);
  };
  const snapshot = (path: string) => ({ val: () => structuredClone(read(path)), exists: () => read(path) !== null });
  return { root, read, write, snapshot, update: vi.fn(), transaction: vi.fn() };
});

vi.mock("firebase/database", () => ({
  query: (reference: unknown) => reference, orderByChild: vi.fn(), equalTo: vi.fn(),
  get: async (reference: { path: string }) => memory.snapshot(reference.path),
  ref: (_database: unknown, path: string) => ({ path }),
  serverTimestamp: () => Date.now(),
  onValue: (_reference: unknown, callback: (snapshot: { val: () => number }) => void) => {
    callback({ val: () => 0 }); return () => undefined;
  },
  set: vi.fn(), update: memory.update,
}));
vi.mock("./client", () => ({ database: {}, rootRef: (path = "") => ({ path }) }));
vi.mock("./ready-transaction", () => ({ runReadyTransaction: memory.transaction }));
vi.mock("../client-release", () => ({ assertCurrentClientRelease: vi.fn().mockResolvedValue(undefined) }));


import { approveClosing, cancelCastConversion, convertTrialCast, deleteIntroducer, departCast, restoreCast, saveCast, saveStaff, updateTrialDay } from "./repository";
import type { CastRecord, IntroducerRecord } from "@/domain/gms";
import type { IntroducerEntryEvent } from "@/domain/month-accounting";
import { castIntroducerOverrideForMonth, castTrialRateForMonth } from "@/domain/cast-monthly";

const user = { uid: "test-op" } as User;
const initialTime = "2026-09-02T03:00:00.000Z";
const intro: IntroducerRecord = { id: "intro-1", name: "紹介者", feeType: "sales10", attendanceAdvisoryEnabled: true,
  entryAdvisoryEnabled: true, note: "", createdAt: initialTime, updatedAt: initialTime };
const trial: CastRecord = { id: "trial-1", name: "花子", legalName: "山田花子", status: "trial", trialDate: "2026-09-01",
  trialHourlyRate: 2000, hourlyRates: {}, introducerId: intro.id, note: "", createdAt: initialTime, updatedAt: initialTime };
const entryPath = (id: string) => "introducerEntryEvents/2026-09/" + id;
const getCast = (id: string) => ({ ...structuredClone(memory.read("casts/" + id) as CastRecord), id });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(initialTime));
  for (const key of Object.keys(memory.root)) delete memory.root[key];
  vi.clearAllMocks();
  memory.write("users/test-op/role", "op");
  memory.write("introducers/intro-1", intro);
  memory.write("casts/trial-1", trial);
  memory.transaction.mockImplementation(async (reference: { path: string }, callback: (value: unknown) => unknown) => {
    const value = callback(structuredClone(memory.read(reference.path)));
    if (value !== undefined) memory.write(reference.path, value);
    return { committed: value !== undefined, snapshot: memory.snapshot(reference.path) };
  });
  memory.update.mockImplementation(async (reference: { path: string }, plan: Record<string, unknown>) => {
    for (const [path, value] of Object.entries(plan)) memory.write([reference.path, path].filter(Boolean).join("/"), value);
  });
});

describe.each(["cast", "staff"] as const)("同名の新規体入登録 %s", (kind) => {
  const date = "2026-09-08";
  const path = kind === "cast" ? "casts" : "staff";
  const register = (name: string, known: string[], storeDate?: string) => {
    const fields = { name, status: "trial" as const, trialDate: date, trialHourlyRate: 2000, note: "" };
    return kind === "cast"
      ? saveCast({ ...fields, legalName: "テスト", hourlyRates: {} }, user, "2026-09", storeDate, known)
      : saveStaff(fields, user, storeDate, known);
  };
  it("店舗と共通で同時に作成しても1件だけを保存し、別人確認後の同時登録も1件だけ追加する", async () => {
    const ids: string[] = [];
    for (const _ of [1, 2]) {
      const outcomes = await Promise.allSettled([register("さくら", ids, date), register(" さくら ", ids)]);
      const successes = outcomes.filter((item) => item.status === "fulfilled");
      expect(successes).toHaveLength(1);
      expect(outcomes.find((item) => item.status === "rejected")?.reason.message).toContain("同名");
      const id = successes[0].value;
      expect(id).toMatch(new RegExp("^" + kind + "_[0-9a-f]{32}$"));
      expect(ids).not.toContain(id);
      await expect(register("さくら", ids)).rejects.toThrow("同名");
      ids.push(id);
      ids.sort();
      expect(memory.read(path + "/" + id)).toMatchObject({ name: "さくら", trialDate: date });
    }
    const rows = Object.values(memory.read(path) as Record<string, { name: string }>);
    expect(rows.filter((row) => row.name === "さくら")).toHaveLength(2);
  });
  it("改名済み・削除済みのIDと元の勤務記録を引き継がない", async () => {
    const original = await register("あき", []);
    memory.write(path + "/" + original + "/name", "改名");
    memory.write("history/day1", { id: original });
    const afterRename = await register("あき", []);
    memory.write(path + "/" + afterRename + "/deletedAt", initialTime);
    const afterDeletion = await register("あき", []);
    expect(new Set([original, afterRename, afterDeletion]).size).toBe(3);
    expect(memory.read(path + "/" + original + "/name")).toBe("改名");
    expect(memory.read(path + "/" + afterRename + "/deletedAt")).toBe(initialTime);
    expect(memory.read("history/day1/id")).toBe(original);
    const [left, right] = await Promise.all([register("みどり", []), register("あお", [])]);
    expect(left).not.toBe(right);
  });
});

describe("キャストの月度管理", () => {
  it("体入時給の変更を拒否し、備考等の編集では旧単価と月別単価を維持する", async () => {
    await expect(saveCast({ ...trial, trialHourlyRate: 2600 }, user, "2026-09")).rejects.toThrow("共通フォームで変更できません");
    await saveCast({ ...trial, note: "追加" }, user, "2026-09");
    expect(getCast(trial.id).trialHourlyRates).toBeUndefined();
    const old = { ...trial, trialHourlyRates: { "2026-09": 2600 } };
    memory.write("casts/trial-1", old);
    await saveCast({ ...old, trialHourlyRate: 2600, note: "編集" }, user, "2026-09");
    const updated = getCast(trial.id);
    expect(updated.trialHourlyRate).toBe(2000);
    expect(castTrialRateForMonth(updated, "2026-10")).toBe(2600);
  });

  it.each(["op", "shop", "accounting"])("店舗登録の権限と営業日を確認し、共通の新規登録権限は維持する %s", async (role) => {
    memory.write("users/test-op/role", role);
    const data = { ...trial, id: undefined, updatedAt: undefined, trialDate: "2026-09-09" };
    const staff = { name: "新規", status: "trial" as const, trialDate: data.trialDate, trialHourlyRate: 1500 };
    const castSave = () => saveCast(data, user, "2026-09", data.trialDate, [trial.id]);
    const staffSave = () => saveStaff(staff, user, data.trialDate);
    if (role === "accounting") {
      await expect(castSave()).rejects.toThrow("権限");
      await expect(staffSave()).rejects.toThrow("権限");
      await expect(updateTrialDay("cast", trial, data.trialDate, 3000, "add", user)).rejects.toThrow("権限");
      await expect(saveCast(data, user, "2026-09", undefined, [trial.id])).resolves.toBeTruthy();
      await expect(saveStaff(staff, user)).resolves.toBeTruthy();
      return;
    }
    const id = await castSave();
    expect(getCast(id)).toMatchObject({ name: trial.name, trialDate: data.trialDate, trialHourlyRate: 2000 });
    expect(memory.read(`staff/${await staffSave()}`)).toMatchObject(staff);
    await expect(saveCast(data, user, "2026-09", "2026-09-10")).rejects.toThrow("営業日と同じ日付");
    await expect(saveStaff(staff, user, "2026-09-10")).rejects.toThrow("営業日と同じ日付");
    memory.write("accountingMonthStates/2026-09", { status: "finalized" });
    await expect(castSave()).rejects.toThrow("月次確定");
    await expect(staffSave()).rejects.toThrow("月次確定");
    await expect(updateTrialDay("cast", trial, data.trialDate, 3000, "add", user)).rejects.toThrow("月次確定");
  });

  it("日別単価で再体入し、入店・入店取消でも元の体入履歴を保持する", async () => {
    const date = "2026-09-02";
    await updateTrialDay("cast", trial, date, 2500, "add", user);
    const repeated = getCast(trial.id);
    expect(repeated).toMatchObject({ trialHourlyRate: 2000, trialDailyRates: { [date]: 2500 } });
    await expect(updateTrialDay("cast", trial, date, 2500, "add", user)).rejects.toThrow("別の端末");
    await expect(updateTrialDay("cast", repeated, date, 2500, "add", user)).rejects.toThrow("すでに");
    await expect(saveCast({ ...repeated, trialDate: "2026-09-03" }, user, "2026-09")).rejects.toThrow("初回");
    await expect(convertTrialCast(trial.id, { ...repeated, hiredAt: trial.trialDate }, user)).rejects.toThrow("最終体入日");
    const id = await convertTrialCast(trial.id, { ...repeated, hiredAt: date, hourlyRates: { "2026-09": 3000 } }, user, "2026-09");
    expect(getCast(id).trialDailyRates).toBeUndefined();
    expect(getCast(trial.id).trialDailyRates).toEqual({ [date]: 2500 });
    await expect(updateTrialDay("cast", getCast(trial.id), "2026-09-03", 2500, "add", user)).rejects.toThrow("入店済み");
    await cancelCastConversion(id, getCast(id).updatedAt, user);
    expect(getCast(trial.id).trialDailyRates).toEqual({ [date]: 2500 });
  });

  it.each(["submitted", "approved", "returned", "withdrawn"])("日次の本人行を確認して取消し、使用中の体入日は保護する %s", async (status) => {
    const date = "2026-09-02";
    await updateTrialDay("cast", trial, date, 2500, "add", user);
    const repeated = getCast(trial.id);
    memory.write("history/day", { status, businessDate: date, casts: [{ masterId: trial.id }] });
    memory.write("users/test-op/role", "accounting");
    await expect(updateTrialDay("cast", repeated, date, null, "remove", user)).rejects.toThrow("使用中");
    expect(memory.read("cashManagementLock")).toBeNull();
    memory.write("history/day", { status, businessDate: date, casts: [{ masterId: "other" }] });
    await updateTrialDay("cast", repeated, date, null, "remove", user);
    expect(getCast(trial.id).trialDailyRates).toBeUndefined();
    expect(getCast(trial.id).trialHourlyRate).toBe(2000);
    expect(memory.read("cashManagementLock")).toBeNull();
  });

  it("同月の後続日限定、送信ロック中と入店ロック中は書き込まない", async () => {
    for (const date of ["2026-09-01", "2026-08-31", "2026-09-31", "2026-10-01"]) {
      await expect(updateTrialDay("cast", trial, date, 2500, "add", user)).rejects.toThrow();
    }
    await expect(updateTrialDay("cast", trial, "2026-09-02", 0, "add", user)).rejects.toThrow("1円以上");
    memory.write("cashManagementLock", { expiresAt: Date.now() + 60000, operation: "submit" });
    await expect(updateTrialDay("cast", trial, "2026-09-02", null, "remove", user)).rejects.toThrow("別の端末");
    memory.write("casts/trial-1/conversionLock", { expiresAt: Date.now() + 60000, operationId: "in-progress" });
    await expect(updateTrialDay("cast", trial, "2026-09-02", 2500, "add", user)).rejects.toThrow();
    expect(getCast(trial.id).trialDailyRates).toBeUndefined();
  });

  it("翌月の時給と紹介者なしを保存し、採用月の時給・紹介者・顧問料は保持する", async () => {
    const cast = await converted();
    vi.setSystemTime(new Date("2026-10-02T03:00:00.000Z"));
    await saveCast({ ...cast, introducerId: undefined, hourlyRates: { "2026-10": 3400 } }, user, "2026-10");
    const updated = getCast(cast.id);
    expect(updated.hourlyRates).toEqual({ "2026-09": 3000, "2026-10": 3400 });
    expect(updated.introducerId).toBe(intro.id);
    expect(castIntroducerOverrideForMonth(updated, "2026-09")).toBeUndefined();
    expect(castIntroducerOverrideForMonth(updated, "2026-11")).toBe(false);
    expect(memory.read(entryPath(cast.id))).toMatchObject({ amount: 30000, introducerId: intro.id });
  });

  it("承認済みの同月体入勤務があれば退店を拒否し、承認待ちだけの翌月は退店できる", async () => {
    const cast = await converted();
    memory.write("history/approved", { businessDate: "2026-09-01", status: "approved",
      casts: [{ kind: "trial", masterId: trial.id, name: trial.name, hours: 2 }] });
    memory.write("history/submitted", { businessDate: "2026-10-03", status: "submitted",
      casts: [{ kind: "regular", masterId: cast.id, name: cast.name, hours: 2 }] });
    await expect(departCast(cast.id, "2026-09-30", cast.updatedAt, user)).rejects.toThrow("承認済みの勤務実績");
    expect(getCast(cast.id).status).toBe("active");
    expect(memory.read("castDepartureLock")).toBeNull();
    await departCast(cast.id, "2026-10-20", cast.updatedAt, user);
    expect(getCast(cast.id)).toMatchObject({ status: "departed", departedAt: "2026-10-20" });
    expect(memory.read("castDepartureLock")).toBeNull();
  });
});
afterEach(() => vi.useRealTimers());

async function converted() {
  const id = await convertTrialCast(trial.id, { ...trial, hiredAt: "2026-09-02", hourlyRates: { "2026-09": 3000 },
    entryAdvisoryFee: 30000, attendanceAdvisoryFee: 500 }, user);
  expect(memory.read(entryPath(id))).toMatchObject({ amount: 30000 });
  return getCast(id);
}

const activeRegistration = {
  name: trial.name, legalName: trial.legalName, status: "active" as const, hiredAt: "2026-09-03",
  hourlyRates: { "2026-09": 3000 }, note: "",
};

function existingNameClaimPath() {
  return "castNameClaims/" + Object.keys(memory.root.castNameClaims as Record<string, unknown>)[0]!;
}

describe("紹介者の削除時刻と操作権の照合", () => {
  const lockPath = "introducerDeletionLocks/" + intro.id;
  const commitPath = "introducerDeletionCommits/" + intro.id;
  const remove = () => deleteIntroducer(intro.id, initialTime, [trial], user);
  function simulateLock(changes: Record<string, unknown>) {
    memory.transaction.mockImplementationOnce(async (reference: { path: string }, apply: (value: null) => object) => {
      expect(reference.path).toBe(lockPath);
      const estimated = apply(null);
      memory.write(reference.path, { ...estimated, ...changes });
      return { committed: true, snapshot: { val: () => estimated } };
    });
  }

  it.each([-127, 6])("トランザクションの推定値と保存時刻が%sミリ秒違っても保存時刻で履歴を作る", async diff => {
    const acquiredAtMs = Date.now() + diff;
    simulateLock({ acquiredAtMs });
    await remove();
    expect(memory.read(commitPath)).toMatchObject({
      deletedAtMs: acquiredAtMs, completedAt: new Date(acquiredAtMs).toISOString(), linkedCastIds: { [trial.id]: true },
    });
    expect(memory.read("introducers/" + intro.id)).toBeNull();
    expect(memory.read(lockPath)).toBeNull();
  });

  it.each([{ token: "other-token" }, { owner: "other-user" }])("別操作のロック %j なら削除と解除をしない", async other => {
    simulateLock(other);
    await expect(remove()).rejects.toThrow("操作権");
    expect(memory.read(commitPath)).toBeNull();
    expect(memory.read("introducers/" + intro.id)).toEqual(intro);
    expect(memory.read(lockPath)).toMatchObject(other);
  });

  it.each([{ acquiredAtMs: null }, { expiresAt: initialTime }, { acquiredAtMs: 0 }])("無効なロック %j は自分の分だけ解放する", async changes => {
    simulateLock(changes);
    await expect(remove()).rejects.toThrow("サーバー時刻");
    expect(memory.read(lockPath)).toBeNull();
    expect(memory.read(commitPath)).toBeNull();
    expect(memory.read("introducers/" + intro.id)).toEqual(intro);
  });

  it("ロックの再読込に失敗した場合は削除せず再試行できる", async () => {
    simulateLock({ acquiredAtMs: Date.now() });
    const read = memory.snapshot;
    const spy = vi.spyOn(memory, "snapshot").mockImplementation(path => {
      if (path === lockPath) throw new Error("再読込エラー");
      return read(path);
    });
    try {
      await expect(remove()).rejects.toThrow("再読込エラー");
    } finally { spy.mockRestore(); }
    expect(memory.read(lockPath)).toBeNull();
    expect(memory.read(commitPath)).toBeNull();
    expect(memory.read("introducers/" + intro.id)).toEqual(intro);
    await remove();
    expect(memory.read(commitPath)).toMatchObject({ introducerId: intro.id });
  });
});

describe("入店顧問料の分割登録", () => {
  const split = { mode: "split" as const, total: 90000, amounts: [20000, 0, 70000] };
  const register = () => saveCast({ ...activeRegistration, introducerId: intro.id,
    entryAdvisoryFee: 999, entryPlanEdit: split }, user, "2026-09");

  it.each(["2026-09", "2026-10", "2026-11"])("削除月%sで別の支払先を継続するキャストの月度設定を再照合し、未確認の削除を防ぐ", async month => {
    const id = await register();
    const next = { ...intro, id: "next", name: "紹介者B" };
    memory.write("introducers/next", next);
    await saveCast({ ...getCast(id), introducerId: next.id, entryPlanEdit: { mode: "split", action: "keep" } }, user, "2026-10");
    const current = getCast(id);
    vi.setSystemTime(new Date(month + "-10T12:00:00Z"));
    await expect(deleteIntroducer(next.id, initialTime, [], user)).rejects.toThrow("紐づくキャスト");
    await expect(deleteIntroducer(next.id, initialTime, [{ id, updatedAt: initialTime }], user)).rejects.toThrow("紐づくキャスト");
    expect(memory.read("introducerDeletionLocks/next")).toBeNull();
    expect(memory.read("introducers/next")).toEqual(next);
    expect(memory.read("introducerDeletionCommits/next")).toBeNull();
    await deleteIntroducer(next.id, initialTime, [{ id, updatedAt: current.updatedAt }], user);
    expect(memory.read("introducers/next")).toBeNull();
    expect(memory.read("introducerDeletionCommits/next")).toMatchObject({ month, introducerId: next.id });
    expect(memory.read("introducerMonthEvents/" + month + "/" + id)).toBeNull();
    expect(getCast(id).entryInstallments).toEqual(current.entryInstallments);
    expect(memory.read("introducers/intro-1")).toEqual(intro);
  });

  it("新規登録で一括額を除外し、保存済みの明細を書き換える直接入力を無視する", async () => {
    const id = await register();
    const cast = getCast(id);
    expect(cast.entryAdvisoryFee).toBe(0);
    expect(cast.monthlyIntroducers?.["2026-09"]).toMatchObject({ entryAdvisoryFee: 0 });
    expect(memory.read(entryPath(id))).toBeNull();
    expect(cast).not.toHaveProperty("entryPlanEdit");
    expect(cast.entryInstallments?.months["2026-10"].amount).toBe(0);
    await saveCast({ ...cast, note: "変更", entryInstallments: undefined }, user, "2026-09");
    expect(getCast(id).entryInstallments).toEqual(cast.entryInstallments);
    await expect(saveCast(cast, user, "2026-09")).rejects.toThrow("別の端末");
  });

  it("一括から変更する場合は旧イベントを同時に消し、一括へ戻すときだけ再作成する", async () => {
    const active = await converted();
    await saveCast({ ...active, entryPlanEdit: split }, user, "2026-09");
    expect(memory.read(entryPath(active.id))).toBeNull();
    const updated = getCast(active.id);
    expect(updated.entryInstallments?.total).toBe(90000);
    await saveCast({ ...updated, entryPlanEdit: { mode: "single" }, entryAdvisoryFee: 30000 }, user, "2026-09");
    expect(getCast(active.id).entryInstallments).toBeUndefined();
    expect(memory.read(entryPath(active.id))).toMatchObject({ amount: 30000 });
  });

  it("体入から入店した分割の後続月に確定処理があれば取消を止める", async () => {
    const id = await convertTrialCast(trial.id, { ...trial, ...activeRegistration, entryPlanEdit: split }, user, "2026-09");
    const cast = getCast(id);
    expect(cast.entryInstallments?.total).toBe(90000);
    expect(memory.read(entryPath(id))).toBeNull();
    memory.write("accountingMonthStates/2026-10", { status: "closing" });
    await expect(cancelCastConversion(id, cast.updatedAt, user)).rejects.toThrow("2026-10");
    memory.write("accountingMonthStates/2026-10", { status: "open" });
    await cancelCastConversion(id, cast.updatedAt, user);
    expect(getCast(id).entryCancelledAt).toBeTruthy();
  });

  it("明示した月から支払先を変更し、紹介者の新規設定を無効にしても既存分割は残す", async () => {
    const id = await register();
    const next = { ...intro, id: "next", name: "紹介者B", feeType: "none" };
    memory.write("introducers/next", next);
    const payload = { ...getCast(id), introducerId: next.id };
    await expect(saveCast(payload, user, "2026-10")).rejects.toThrow("処理方法");
    await saveCast({ ...payload, entryPlanEdit: { mode: "split", action: "transfer" } }, user, "2026-10");
    const cast = getCast(id);
    expect(cast.entryInstallments?.months["2026-09"].introducerId).toBe(intro.id);
    expect(cast.entryInstallments?.months["2026-11"].introducerId).toBe(next.id);
    memory.write("introducers/next/entryAdvisoryEnabled", false);
    const { introducerId: _, ...update } = cast;
    await saveCast({ ...update, entryPlanEdit: { ...split, amounts: [20000, 35000, 35000] } }, user, "2026-10");
    expect(getCast(id).entryInstallments?.months["2026-11"]).toMatchObject({ amount: 35000, introducerId: "next" });
  });

  it("退店月まで有効で、取消後は確定した回を復元しない", async () => {
    const id = await register();
    await departCast(id, "2026-09-20", getCast(id).updatedAt, user);
    const cast = getCast(id);
    expect(cast.entryInstallments?.months["2026-09"].cancelled).toBeUndefined();
    expect(cast.entryInstallments?.months["2026-11"].cancelled).toBe("departed");
    memory.write("accountingMonthStates/2026-10", { status: "closed" });
    await restoreCast(id, cast.updatedAt, user);
    const plan = getCast(id).entryInstallments!;
    expect(plan.months["2026-10"].cancelled).toBe("departed");
    expect(plan.months["2026-11"].cancelled).toBeUndefined();
  });
});

describe("入店取消", () => {
  it("承認済み体入・未承認在籍の日次を保持したまま元の体入IDへ戻し、同名で入店し直せる", async () => {
    const active = await converted();
    const trialDay = { businessDate: "2026-09-01", status: "approved",
      casts: [{ kind: "trial", masterId: trial.id, hours: 2, hourlyRate: 2000, dailyPayment: 4000 }] };
    const unapprovedDay = { businessDate: "2026-09-02", status: "submitted", updatedAt: initialTime,
      checksum: "checksum", submissionId: "submission", casts: [{ kind: "regular", masterId: active.id, hours: 2 }] };
    memory.write("history/trial-day", trialDay);
    memory.write("history/unapproved-day", unapprovedDay);
    vi.setSystemTime(new Date("2026-09-03T03:00:00.000Z"));

    await cancelCastConversion(active.id, active.updatedAt, user);

    const restored = getCast(trial.id);
    expect(restored).toMatchObject({ status: "trial", trialDate: trial.trialDate, trialHourlyRate: trial.trialHourlyRate });
    expect(restored.convertedToCastId).toBeUndefined();
    expect(getCast(active.id)).toMatchObject({ entryCancelledAt: expect.any(String), deletedAt: expect.any(String), deletedBy: user.uid });
    expect(memory.read("history/trial-day")).toEqual(trialDay);
    expect(memory.read("history/unapproved-day")).toEqual(unapprovedDay);
    expect(memory.read(entryPath(active.id))).toMatchObject({ amount: 30000 });
    expect(memory.read("cashManagementLock")).toBeNull();

    await expect(approveClosing("unapproved-day", unapprovedDay, user)).rejects.toThrow("入店取消済みの在籍キャスト");
    expect(memory.read("history/unapproved-day")).toEqual(unapprovedDay);
    const nextEntry = {
      ...restored, hiredAt: "2026-09-03", hourlyRates: { "2026-09": 3000 },
    };
    memory.write("accountingMonthStates/2026-09", { status: "closed" });
    await expect(convertTrialCast(trial.id, nextEntry, user, "2026-09")).rejects.toThrow("先に月次確定を解除");
    expect(getCast(trial.id).convertedToCastId).toBeUndefined();
    memory.write("accountingMonthStates/2026-09", { status: "open" });
    const nextId = await convertTrialCast(trial.id, nextEntry, user, "2026-09");
    expect(nextId).not.toBe(active.id);
    expect(getCast(trial.id).convertedToCastId).toBe(nextId);
  });

  it.each(["入店", "新規在籍", "退店取消"])("%sでは取消時の通信断で残った名義を回収できる", async (operation) => {
    const active = await converted();
    const claimPath = existingNameClaimPath();
    const staleClaim = operation === "新規在籍" ? active.id : { id: active.id, state: "committed" };
    memory.write(claimPath, staleClaim);
    vi.setSystemTime(new Date("2026-09-04T03:00:00.000Z"));
    const transact = memory.transaction.getMockImplementation()!;
    memory.transaction.mockImplementation(async (reference, callback) => {
      if (reference.path === claimPath) throw new Error("通信断");
      return transact(reference, callback);
    });
    await expect(cancelCastConversion(active.id, active.updatedAt, user)).rejects.toThrow("旧い重複防止情報を解放");
    expect(getCast(active.id)).toMatchObject({ entryCancelledAt: expect.any(String), deletedAt: expect.any(String) });
    expect(memory.read(claimPath)).toEqual(staleClaim);
    memory.transaction.mockImplementation(transact);

    let nextId: string;
    if (operation === "入店") {
      nextId = await convertTrialCast(trial.id, { ...getCast(trial.id), ...activeRegistration }, user, "2026-09");
    } else if (operation === "退店取消") {
      nextId = "departed-same-name";
      memory.write("casts/" + nextId, { ...activeRegistration, status: "departed", hiredAt: "2026-09-01",
        departedAt: "2026-09-02", createdAt: initialTime, updatedAt: initialTime });
      await restoreCast(nextId, initialTime, user);
    } else {
      nextId = await saveCast(activeRegistration, user, "2026-09");
    }
    expect(nextId).not.toBe(active.id);
    expect(getCast(nextId).status).toBe("active");
    expect(memory.read(claimPath)).toEqual({ id: nextId, state: "committed" });
  });

  it("通常の論理削除に紐づく名義は回収しない", async () => {
    const active = await converted();
    const claimPath = existingNameClaimPath();
    memory.write("casts/" + active.id + "/deletedAt", initialTime);
    await expect(saveCast(activeRegistration, user, "2026-09")).rejects.toThrow("同じキャスト名の在籍キャスト");
    expect(memory.read(claimPath)).toEqual({ id: active.id, state: "committed" });
  });

  it("名義の回収前に別のキャストが取得した場合はその名義を保持する", async () => {
    const active = await converted();
    const claimPath = existingNameClaimPath();
    memory.write("casts/" + active.id, { ...active, deletedAt: initialTime, entryCancelledAt: initialTime });
    const nextClaim = { id: "another-owner", state: "committed" };
    const transact = memory.transaction.getMockImplementation()!;
    let claimAttempts = 0;
    memory.transaction.mockImplementation(async (reference, callback) => {
      if (reference.path === claimPath && ++claimAttempts === 2) memory.write(claimPath, nextClaim);
      return transact(reference, callback);
    });
    await expect(saveCast(activeRegistration, user, "2026-09")).rejects.toThrow("同じキャスト名の在籍キャスト");
    expect(memory.read(claimPath)).toEqual(nextClaim);
  });

  it("別月の承認済み在籍勤務があれば元の入店登録を保持する", async () => {
    const active = await converted();
    memory.write("history/regular-day", { businessDate: "2026-10-05", status: "approved",
      casts: [{ kind: "regular", masterId: active.id, hours: 2 }] });

    await expect(cancelCastConversion(active.id, active.updatedAt, user)).rejects.toThrow("承認済みの在籍勤務");

    expect(getCast(active.id).deletedAt).toBeUndefined();
    expect(getCast(trial.id).convertedToCastId).toBe(active.id);
    expect(memory.read("cashManagementLock")).toBeNull();
  });

  it("取消の一括保存が拒否されたときは双方の元データを保持し、日次ロックを解放する", async () => {
    const active = await converted();
    const originalTrial = getCast(trial.id);
    memory.update.mockRejectedValue(new Error("PERMISSION_DENIED"));

    await expect(cancelCastConversion(active.id, active.updatedAt, user)).rejects.toThrow("PERMISSION_DENIED");

    expect(getCast(active.id)).toEqual(active);
    expect(getCast(trial.id)).toEqual(originalTrial);
    expect(memory.read("cashManagementLock")).toBeNull();
  });

  it("本人が載る後月の現行確定名簿を全て示し、旧版・同名別人・名簿未保存を含めない", async () => {
    const active = await converted();
    const rosterPath = (month: string, revision: number) => `accountingMonthSnapshots/${month}/${revision}/castSalesRankingRoster`;
    const setState = (month: string, status: "closed" | "open") =>
      memory.write(`accountingMonthStates/${month}`, { status, currentSnapshotRevision: 2 });
    const entry = { id: active.id, name: "確定時の名前" };
    setState("2026-10", "closed");
    memory.write(rosterPath("2026-10", 2), { schemaVersion: 1, entries: [entry] });
    setState("2026-11", "closed");
    memory.write(rosterPath("2026-11", 2), { schemaVersion: 1, entries: { 0: entry } });
    setState("2026-12", "closed");
    memory.write(rosterPath("2026-12", 1), { schemaVersion: 1, entries: [entry] });
    setState("2027-01", "closed");
    memory.write(rosterPath("2027-01", 2), { schemaVersion: 1, entries: [{ id: "other", name: active.name }] });

    await expect(cancelCastConversion(active.id, active.updatedAt, user)).rejects.toThrow(
      "2026-10月度、2026-11月度は月次確定処理中または確定済みです。先に月次確定を解除してください。",
    );
    expect(getCast(active.id).entryCancelledAt).toBeUndefined();
    expect(getCast(trial.id).convertedToCastId).toBe(active.id);
    expect(memory.read("cashManagementLock")).toBeNull();

    setState("2026-10", "open");
    setState("2026-11", "open");
    await cancelCastConversion(active.id, active.updatedAt, user);
    expect(getCast(trial.id).convertedToCastId).toBeUndefined();
    expect(memory.read(rosterPath("2026-10", 2))).toEqual({ schemaVersion: 1, entries: [entry] });
  });

  it.each(["closing", "closed"])("採用月が%sなら月次確定の解除を要求する", async (status) => {
    const active = await converted();
    memory.write("accountingMonthStates/2026-09", { status });

    await expect(cancelCastConversion(active.id, active.updatedAt, user)).rejects.toThrow("先に月次確定を解除");

    expect(getCast(active.id).entryCancelledAt).toBeUndefined();
    expect(getCast(trial.id).convertedToCastId).toBe(active.id);
    expect(memory.read("cashManagementLock")).toBeNull();
  });
});

describe("在籍化後の入店顧問料0円訂正", () => {
  it.each(["2026-09-20T03:00:00.000Z", "2026-10-01T03:00:00.000Z"])("%sの保存で原本と0円履歴をまとめて更新する", async (time) => {
    const cast = await converted();
    const original = memory.read(entryPath(cast.id)) as IntroducerEntryEvent;
    vi.setSystemTime(new Date(time));
    await saveCast({ ...cast, entryAdvisoryFee: 0 }, user);
    expect(getCast(cast.id)).toMatchObject({ entryAdvisoryFee: 0, attendanceAdvisoryFee: 500, convertedFromTrialId: trial.id });
    expect(memory.read(entryPath(cast.id))).toMatchObject({ amount: 0, createdAt: original.createdAt, createdBy: original.createdBy, updatedBy: user.uid });
    expect(memory.update).toHaveBeenLastCalledWith({ path: "" }, expect.objectContaining({
      ["casts/" + cast.id]: expect.objectContaining({ entryAdvisoryFee: 0 }),
      [entryPath(cast.id)]: expect.objectContaining({ amount: 0 }),
    }));
    const zeroEvent = structuredClone(memory.read(entryPath(cast.id)));
    vi.setSystemTime(new Date("2026-10-02T03:00:00.000Z"));
    await saveCast({ ...getCast(cast.id), note: "備考のみ" }, user);
    expect(memory.read(entryPath(cast.id))).toEqual(zeroEvent);
  });

  it("旧処理でマスタだけ0円になった場合も再保存で採用月を訂正する", async () => {
    const cast = await converted();
    memory.write("casts/" + cast.id + "/entryAdvisoryFee", 0);
    vi.setSystemTime(new Date("2026-10-01T03:00:00.000Z"));
    await saveCast({ ...getCast(cast.id), entryAdvisoryFee: 0 }, user);
    expect(memory.read(entryPath(cast.id))).toMatchObject({ amount: 0 });
  });

  it("旧処理で取消し履歴が消えていた場合も0円を再保存できる", async () => {
    const cast = await converted();
    memory.write("casts/" + cast.id + "/entryAdvisoryFee", 0);
    memory.write(entryPath(cast.id), null);
    vi.setSystemTime(new Date("2026-10-01T03:00:00.000Z"));
    await saveCast(getCast(cast.id), user);
    expect(memory.read(entryPath(cast.id))).toMatchObject({ amount: 0, introducerId: intro.id });
  });

  it("元々0円で履歴がない確定済みキャストも備考は編集できる", async () => {
    const cast = await converted();
    memory.write("casts/" + cast.id + "/entryAdvisoryFee", 0);
    memory.write(entryPath(cast.id), null);
    memory.write("accountingMonthStates/2026-09", { status: "closed" });
    vi.setSystemTime(new Date("2026-10-01T03:00:00.000Z"));
    await saveCast({ ...getCast(cast.id), note: "備考の訂正" }, user);
    expect(getCast(cast.id)).toMatchObject({ note: "備考の訂正", entryAdvisoryFee: 0 });
    expect(memory.read(entryPath(cast.id))).toBeNull();
  });

  it.each(["closing", "closed"])("採用月が%sなら翌月の0円訂正も拒否し元の値を保持する", async (status) => {
    const cast = await converted();
    memory.write("accountingMonthStates/2026-09", { status });
    vi.setSystemTime(new Date("2026-10-01T03:00:00.000Z"));
    await expect(saveCast({ ...cast, entryAdvisoryFee: 0 }, user)).rejects.toThrow("月次確定処理中または確定済み");
    expect(getCast(cast.id).entryAdvisoryFee).toBe(30000);
    expect(memory.read(entryPath(cast.id))).toMatchObject({ amount: 30000 });
  });

  it("他端末で更新されたキャストの0円訂正は拒否する", async () => {
    const cast = await converted();
    memory.write("casts/" + cast.id + "/updatedAt", "2026-09-10T03:00:00.000Z");
    await expect(saveCast({ ...cast, entryAdvisoryFee: 0 }, user)).rejects.toThrow("別の端末で更新");
    expect(memory.read(entryPath(cast.id))).toMatchObject({ amount: 30000 });
  });

  it("原子的保存が失敗したらマスタと入店顧問料をともに保持する", async () => {
    const cast = await converted();
    vi.setSystemTime(new Date("2026-09-20T03:00:00.000Z"));
    memory.update.mockRejectedValue(new Error("PERMISSION_DENIED"));
    await expect(saveCast({ ...cast, entryAdvisoryFee: 0 }, user)).rejects.toThrow("PERMISSION_DENIED");
    expect(getCast(cast.id).entryAdvisoryFee).toBe(30000);
    expect(memory.read(entryPath(cast.id))).toMatchObject({ amount: 30000 });
  });

  it("翌月に別紹介者へ変更しても採用月の別紹介者の顧問料は変更しない", async () => {
    const cast = await converted();
    memory.write("introducers/intro-2", { ...intro, id: "intro-2", name: "別紹介者" });
    vi.setSystemTime(new Date("2026-10-01T03:00:00.000Z"));
    await saveCast({ ...cast, introducerId: "intro-2", entryAdvisoryFee: 0 }, user);
    expect(memory.read(entryPath(cast.id))).toMatchObject({ amount: 30000, introducerId: intro.id });
  });
});
