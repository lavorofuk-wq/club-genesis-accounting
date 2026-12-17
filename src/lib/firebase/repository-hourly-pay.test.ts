import { beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "firebase/auth";
import { posSubmissionClaimKey, type DailyCast, type DailyClosing, type DailyStaffWork } from "@/domain/gms";

const memory = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  get: vi.fn(),
  transaction: vi.fn(),
  update: vi.fn(),
}));

vi.mock("firebase/database", () => ({
  get: memory.get,
  query: (reference: unknown) => reference, orderByChild: vi.fn(), equalTo: vi.fn(),
  ref: (_database: unknown, path: string) => ({ path }),
  serverTimestamp: () => Date.now(),
  onValue: (_reference: unknown, callback: (snapshot: { val: () => number }) => void) => {
    callback({ val: () => 0 }); return () => undefined;
  }, set: vi.fn(), update: memory.update,
}));
vi.mock("./client", () => ({ database: {}, rootRef: (path = "") => ({ path }) }));
vi.mock("./ready-transaction", () => ({ runReadyTransaction: memory.transaction }));
vi.mock("../client-release", () => ({ assertCurrentClientRelease: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/domain/gms", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/domain/gms")>(),
  // POS原本の検証は専用テストに任せ、ここではrepositoryの金額・再送検証を実行する。
  parsePosClosingV3: vi.fn().mockResolvedValue(undefined),
}));

import { loadWorkspaceData, submitClosing } from "./repository";

const user = { uid: "test-shop" } as User;
const timestamp = "2026-09-09T12:00:00.000Z";
const id = "daily_20260909";
const path = `history/${id}`;

function staff(payment: number, overrides: Partial<DailyStaffWork> = {}): DailyStaffWork {
  return { staffId: "staff-1", name: "体入スタッフ", kind: "trial", startTime: "20:00", endTime: "21:15",
    hours: 1.25, hourlyRate: 1203, dailyPayment: payment, ...overrides };
}

function fixture(payment: number): DailyClosing {
  const sales = { totalSales: 10000, cashSales: 10000, cardSales: 0 };
  const customers = { groupCount: 0, totalCustomers: 0 };
  const nominations = { honShimeiCount: 0, jonaiCount: 0 };
  const expectedClosingCash = sales.cashSales + 200000 - payment;
  return {
    id, businessDate: "2026-09-09", status: "submitted", submissionId: "submission-1", checksum: "a".repeat(64),
    updatedAt: timestamp, sales, customers, nominations, casts: [], staffWork: [staff(payment)], drivers: [], expenses: [],
    staffDailyPaymentTotal: payment, dispatchStaffPayment: 0, dispatchCastPayment: 0, dispatchFee: 0, liquorDeliveryAmount: 0,
    cash: { ...sales, cashFloat: 200000, expenseAndPaymentTotal: payment, expectedClosingCash,
      actualClosingCash: expectedClosingCash, cashProfit: expectedClosingCash - 200000, difference: 0,
      funding: { schema: 2, previousClosingId: "", previousBusinessDate: "", previousClosingCash: 200000,
        openingShortfall: 0, openingPersonalDebt: 0, companyReplenishment: 0, personalReplenishment: 0,
        companyTransfer: 0, personalRepayment: 0, closingPersonalDebt: 0, confirmed: true } },
    posSnapshot: { schema: "club-genesis-pos-closing", schemaVersion: 3, businessDate: "2026-09-09", status: "closed",
      submissionId: "submission-1", checksum: "a".repeat(64), generatedAt: timestamp,
      checksumAlgorithm: "sha256", checksumCanonicalization: "recursive-key-sort-v1",
      sales, customers, nominations, transactions: [], castSales: [], castWork: [], enteredCasts: [], exitedCasts: [], trialCasts: [],
      rosterSnapshot: { complete: true, capturedAt: timestamp, casts: [] }, lifecycleEvents: [] },
  };
}

function saved(payment = 1500): DailyClosing {
  return { ...fixture(payment), status: "returned" };
}

beforeEach(() => {
  memory.values.clear();
  vi.clearAllMocks();
  memory.values.set("users/test-shop/role", "shop");
  const trial = { status: "trial", trialHourlyRate: 1203, trialDate: "2026-09-09" };
  memory.values.set("staff/staff-1", { ...trial, name: "体入スタッフ" });
  for (const id of ["cast-1", "corrected-cast"]) memory.values.set(`casts/${id}`, { ...trial, name: "体入キャスト" });
  memory.get.mockImplementation(async (reference: { path: string }) => ({
    val: () => structuredClone(memory.values.get(reference.path) ?? null),
    exists: () => memory.values.has(reference.path),
  }));
  memory.transaction.mockImplementation(async (reference: { path: string }, callback: (value: unknown) => unknown) => {
    const value = callback(structuredClone(memory.values.get(reference.path) ?? null));
    if (value !== undefined) memory.values.set(reference.path, structuredClone(value));
    return { committed: value !== undefined, snapshot: { val: () => value } };
  });
  memory.update.mockImplementation(async (_reference: unknown, plan: Record<string, unknown>) => {
    for (const [path, value] of Object.entries(plan)) memory.values.set(path, structuredClone(value));
  });
});

describe("社員日払いの送信と再編集", () => {
  function employeeClosing(amount = 10000): DailyClosing {
    const closing = fixture(amount);
    closing.staffWork = [];
    closing.staffDailyPaymentTotal = 0;
    closing.employeePayments = [{ staffId: "employee-1", name: "社員A", dailyPayment: amount }];
    return closing;
  }
  function seedEmployee(extra: object = {}) {
    memory.values.set("staff/employee-1", { employmentType: "employee", name: "社員A", status: "active", hiredAt: "2026-09-01", ...extra });
  }
  it("時給・勤務なしで社員日払いを保存し、現金から一度だけ差し引く", async () => {
    seedEmployee();
    const value = employeeClosing();
    await submitClosing(value, user);
    expect(memory.values.get(path)).toMatchObject({ employeePaymentsJson: JSON.stringify(value.employeePayments), staffDailyPaymentTotal: 0,
      cash: { expenseAndPaymentTotal: 10000, cashProfit: 0, expectedClosingCash: 200000 } });
  });
  it("改名・削除後の差戻しでも、保存時の社員名・支払明細・現金を維持できる", async () => {
    seedEmployee({ name: "変更後", deletedAt: timestamp });
    const value = employeeClosing(3500);
    const before = { ...structuredClone(value), status: "returned", employeePayments: undefined, employeePaymentsJson: JSON.stringify(value.employeePayments) };
    memory.values.set(path, before); memory.values.set("history", { [id]: before });
    await submitClosing(value, user, timestamp);
    expect(memory.values.get(path)).toMatchObject({ employeePaymentsJson: JSON.stringify(value.employeePayments), cash: value.cash });
  });
  it.each([{ employmentType: undefined }, { name: "別の名前" }, { hiredAt: "2026-10-01" },
    { status: "departed", departedAt: "2026-09-08" }, { deletedAt: timestamp }])("社員の区分・本人・在籍期間が不正な新規日払いは保存しない: %j", async (extra) => {
    seedEmployee(extra);
    await expect(submitClosing(employeeClosing(), user)).rejects.toThrow();
    expect(memory.values.has(path)).toBe(false);
  });
  it("日払いだけ変更して現金が不整合な社員明細を保存しない", async () => {
    seedEmployee();
    const value = employeeClosing(); value.employeePayments![0].dailyPayment = 9000;
    await expect(submitClosing(value, user)).rejects.toThrow("合計が現金照合と一致しません");
    expect(memory.values.has(path)).toBe(false);
  });
  it("社員をアルバイト勤務・給与へ混ぜる送信を拒否する", async () => {
    memory.values.set("staff/staff-1", { employmentType: "employee" });
    await expect(submitClosing(fixture(1503), user)).rejects.toThrow("社員日払い欄");
    expect(memory.values.has(path)).toBe(false);
  });
  it("同じ社員の日払い重複を拒否する", async () => {
    seedEmployee();
    const value = employeeClosing(); value.employeePayments!.push({ ...value.employeePayments![0] });
    await expect(submitClosing(value, user)).rejects.toThrow();
    expect(memory.values.has(path)).toBe(false);
  });
});

describe("日次送信の再編集元と重複営業日の保護", () => {
  function protectedRecords() {
    // 送信中の排他ロック以外は、エラー時に支払実績・履歴・重複防止記録を含めて不変。
    return structuredClone([...memory.values.entries()].filter(([key]) => key !== "cashManagementLock"));
  }

  function seedExisting(before: DailyClosing) {
    memory.values.set(`history/${before.id}`, before);
    memory.values.set("history", { [before.id]: before });
    memory.values.set(`posSubmissionClaims/${posSubmissionClaimKey(before.checksum)}`, {
      id: before.id, state: "committed", token: "existing-claim-token",
    });
    memory.values.set(`cashRevisions/${before.id}/existing-revision`, {
      dailyId: before.id, beforeCash: before.cash, beforeUpdatedAt: before.updatedAt,
    });
  }

  function expectNoBusinessWrites(before: ReturnType<typeof protectedRecords>) {
    expect(protectedRecords()).toEqual(before);
    expect(memory.update).not.toHaveBeenCalled();
    expect(memory.transaction.mock.calls.every(([reference]) => reference.path === "cashManagementLock")).toBe(true);
  }

  it("店舗原本へ廃止済みの計算射影を混入できない", async () => {
    const value = fixture(1500);
    value.casts = [{
      masterId: "cast-1", posCastId: "pos-cast-1", name: "テストキャスト", kind: "regular",
      startTime: "20:00", endTime: "21:00", hours: 1, hourlyRate: 3000,
      honShimeiCount: 0, banaiShimeiCount: 0, dohanCount: 0, dohanBack: 0,
      honShimeiSales: 0, jonaiExtensionSales: 0, drinkSales: 0, bottles: [], liquorCost: 0,
      beautyAllowance: 0, dailyPayment: 0, advancePayment: 0, transportFee: 0,
      accountingCorrection: { sourceClosingId: id, sourceEntryId: "entry-1", productClassifications: {} },
    } as DailyCast];
    await expect(submitClosing(value, user)).rejects.toThrow("現在は使用できない編集情報");
    expect(memory.update).not.toHaveBeenCalled();
  });

  it.each(["castInputRevision", "castReturnHandoffId", "castReturnProductAllocation"])(
    "廃止済みの %s を新規・再送データに混入できない", async (key) => {
      const value = { ...fixture(1503), [key]: { unexpected: true } };
      await expect(submitClosing(value, user)).rejects.toThrow("現在は使用できない編集情報");
      seedExisting(saved());
      const before = protectedRecords();
      await expect(submitClosing(value, user, timestamp)).rejects.toThrow("現在は使用できない編集情報");
      expectNoBusinessWrites(before);
    },
  );

  it.each(["shop", "accounting", "op"] as const)("%s の読込は廃止済みデータへアクセスしない", async (role) => {
    memory.values.set("castDailyCorrections", { invalid: { active: true } });
    memory.values.set("castReturnHandoffs", { invalid: { draft: {} } });
    const workspace = await loadWorkspaceData(role);
    expect(workspace).not.toHaveProperty("castCorrections");
    expect(workspace).not.toHaveProperty("castReturnHandoffs");
    expect(memory.get.mock.calls.every(([reference]) => !/castDailyCorrection|castReturnHandoff/.test(reference.path))).toBe(true);
  });

  it("店舗でも月度紹介者の表示に必要な削除・再設定履歴を取得する", async () => {
    const completedAt = "2026-08-24T10:00:00.000Z";
    const completedAtMs = Date.parse(completedAt);
    memory.values.set("introducerDeletionCommits", { "intro-1": {
      id: "intro-1", introducerId: "intro-1", introducerName: "紹介者", month: "2026-08",
      token: "delete-token", owner: user.uid, deletedAtMs: completedAtMs, completedAt, completedAtMs,
    } });
    memory.values.set("introducerMonthEvents", { "2026-08": { "cast-1": {
      id: "cast-1", castId: "cast-1", castName: "キャスト", month: "2026-08", state: "reassigned",
      deletedIntroducerId: "intro-1", deletedIntroducerName: "紹介者", deletedAt: completedAt, deletedBy: user.uid,
      revision: 2, createdAt: completedAt, createdBy: user.uid, updatedAt: completedAt, updatedBy: user.uid,
      reassignedAt: completedAt, reassignedBy: user.uid,
      introducer: { id: "intro-2", name: "新しい紹介者", feeType: "sales10", attendanceAdvisoryEnabled: false,
        entryAdvisoryEnabled: false, attendanceAdvisoryFee: 0, entryAdvisoryFee: 0 },
    } } });
    const workspace = await loadWorkspaceData("shop");
    expect(workspace.introducerDeletionCommits).toEqual([
      expect.objectContaining({ introducerId: "intro-1", month: "2026-08" }),
    ]);
    expect(workspace.introducerMonthEvents).toEqual([
      expect.objectContaining({ castId: "cast-1", state: "reassigned", introducer: expect.objectContaining({ id: "intro-2" }) }),
    ]);
  });

  it("店舗では取消前の送迎を訂正するために入店取消済みの在籍IDを保持する", async () => {
    memory.values.set("casts", {
      cancelled: { name: "取消済み", deletedAt: timestamp, entryCancelledAt: timestamp },
      deleted: { name: "通常削除", deletedAt: timestamp },
    });
    const workspace = await loadWorkspaceData("shop");
    expect(workspace.casts).toEqual([]);
    expect(workspace.archivedCasts).toEqual([expect.objectContaining({ id: "cancelled" })]);
  });

  it.each([
    { status: "returned" as const, operation: /再編集/ },
    { status: "withdrawn" as const, operation: /再編集/ },
    { status: "submitted" as const, operation: /取下げ/ },
    { status: "approved" as const, operation: /差し?戻/ },
  ])("$status の同営業日を新規送信しても上書きせず、営業日と必要な操作を案内する", async ({ status, operation }) => {
    const before = { ...saved(), status };
    seedExisting(before);
    const snapshot = protectedRecords();
    const result = await submitClosing(fixture(1503), user).then(() => null, (error: unknown) => error);
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toContain(before.businessDate);
    expect((result as Error).message).toMatch(operation);
    expect((result as Error).message).not.toContain("再編集元データが確認できません");
    expectNoBusinessWrites(snapshot);
    expect(memory.values.get(path)).toMatchObject({ staffWork: before.staffWork, cash: before.cash });
  });

  it.each([id, "old-daily-record"])("削除された再編集元 %s を新規データとして復活させない", async (deletedId) => {
    const otherDay = { ...saved(), id: "daily_20260908", businessDate: "2026-09-08" };
    seedExisting(otherDay);
    const snapshot = protectedRecords();
    const value = { ...fixture(1503), id: deletedId };
    const result = await submitClosing(value, user, timestamp).then(() => null, (error: unknown) => error);
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toContain(value.businessDate);
    expect((result as Error).message).toMatch(/再編集元/);
    expect((result as Error).message).toMatch(/削除|見つかりません|存在しません/);
    expectNoBusinessWrites(snapshot);
    expect(memory.values.has(`history/${deletedId}`)).toBe(false);
  });

  it("以前の形式のIDで保存された同営業日も新規送信せず再編集へ案内する", async () => {
    const before = { ...saved(), id: "legacy-daily-record" };
    seedExisting(before);
    const snapshot = protectedRecords();
    const result = await submitClosing(fixture(1503), user).then(() => null, (error: unknown) => error);
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toContain(before.businessDate);
    expect((result as Error).message).toContain("再編集");
    expect((result as Error).message).toContain("すでに保存されています");
    expectNoBusinessWrites(snapshot);
    expect(memory.values.has(path)).toBe(false);
  });
});

describe("体入スタッフの日別1円給与と既存実支払の送信検証", () => {
  it.each(["regular", "trial"] as const)("%sスタッフの0円時給勤務は新規・再送とも保存しない", async (kind) => {
    const value = fixture(0);
    value.staffWork = [staff(0, { kind, hourlyRate: 0 })];
    await expect(submitClosing(value, user)).rejects.toThrow("スタッフ時給を1円以上");
    const before = { ...value, status: "returned" as const };
    memory.values.set(path, before);
    await expect(submitClosing(value, user, timestamp)).rejects.toThrow("スタッフ時給を1円以上");
    expect(memory.values.get(path)).toEqual(before);
  });

  it.each([
    { hours: 1 }, { startTime: "99:00" }, { endTime: "02:99" }, { startTime: "" },
  ])("スタッフの出退勤と保存時間の不整合は送信前に拒否する %#", async (override) => {
    const value = fixture(1503);
    Object.assign(value.staffWork[0], override);
    await expect(submitClosing(value, user)).rejects.toThrow("スタッフ勤務時間が出退勤時刻と一致しません");
    expect(memory.transaction.mock.calls.some(([reference]) => reference.path.startsWith("history/"))).toBe(false);
  });

  it("新規送信は当日1203円×1.25時間の1円未満切捨て1503円を許可する", async () => {
    const value = fixture(1503);
    await submitClosing(value, user);
    expect(memory.values.get(path)).toMatchObject({ status: "submitted", staffDailyPaymentTotal: 1503,
      staffWork: [staff(1503)], cash: value.cash });
  });

  it.each([0, 1500, 1501, 1504])("給与と異なる体入スタッフの実支払額%s円を現金照合と一緒に保存する", async (payment) => {
    const value = fixture(payment);
    value.staffWork[0].hourlyRate = 1800;
    await submitClosing(value, user);
    expect(memory.values.get(path)).toMatchObject({ staffWork: [{ hourlyRate: 1800, dailyPayment: payment }], cash: value.cash });
  });

  it("体入スタッフの実支払額に1円未満の端数を認めない", async () => {
    await expect(submitClosing(fixture(1503.75), user)).rejects.toThrow("体入日払いは1円単位");
    expect(memory.transaction.mock.calls.some(([reference]) => reference.path.startsWith("history/"))).toBe(false);
  });

  it("再送ではサーバーに保存された旧1500円の実支払額と現金照合を維持できる", async () => {
    const before = saved();
    memory.values.set(path, before);
    const value = fixture(1500);
    await submitClosing(value, user, timestamp);
    expect(memory.get).toHaveBeenCalledWith({ path });
    expect(memory.values.get(path)).toMatchObject({ staffDailyPaymentTotal: 1500, staffWork: before.staffWork, cash: before.cash });
    expect(before).toEqual(saved());
  });

  it("勤務時間を修正しても、同じスタッフの既支払実額はそのまま維持できる", async () => {
    memory.values.set(path, saved());
    const value = fixture(1500);
    value.staffWork[0].hours = 1.5;
    value.staffWork[0].endTime = "21:30";
    await submitClosing(value, user, timestamp);
    expect(memory.values.get(path)).toMatchObject({ staffWork: [{ hours: 1.5, dailyPayment: 1500 }] });
  });

  it("Firebaseが旧勤務配列をオブジェクトで返しても保存済み実額を維持する", async () => {
    const before = saved();
    memory.values.set(path, { ...before, staffWork: { 0: before.staffWork[0] } });
    await submitClosing(fixture(1500), user, timestamp);
    expect(memory.values.get(path)).toMatchObject({ staffDailyPaymentTotal: 1500, staffWork: before.staffWork, cash: before.cash });
  });

  it("再送時に実支払額を変更した場合は既存の現金改訂手順を要求する", async () => {
    const before = saved();
    memory.values.set(path, before);
    await expect(submitClosing(fixture(1501), user, timestamp)).rejects.toThrow("保存済みの現金記録を変更する理由");
    expect(memory.values.get(path)).toEqual(before);
    expect(memory.transaction.mock.calls.some(([reference]) => reference.path.startsWith("history/"))).toBe(false);
  });

  it("差戻し後はマスタがなくても、同じ本人の時給訂正と旧日払い額の保持ができる", async () => {
    memory.values.set(path, saved());
    memory.values.delete("staff/staff-1");
    const value = fixture(1500);
    value.staffWork[0].hourlyRate = 1800;
    await submitClosing(value, user, timestamp);
    expect(memory.values.get(path)).toMatchObject({ staffWork: [{ hourlyRate: 1800, dailyPayment: 1500 }] });
  });

  it.each([
    { staffId: "other-staff" },
    { kind: "regular" as const },
  ])("別スタッフ・別区分の保存済み行で取消済み体入日を復活させない %#", async (override) => {
    const before = saved();
    before.staffWork[0] = { ...before.staffWork[0], ...override };
    memory.values.set(path, before);
    memory.values.set("staff/staff-1", { name: "体入スタッフ", status: "trial", trialDate: "2026-09-01" });
    await expect(submitClosing(fixture(1500), user, timestamp)).rejects.toThrow("体入登録が営業日と一致しません");
    expect(memory.transaction.mock.calls.some(([reference]) => reference.path.startsWith("history/"))).toBe(false);
  });

  it("同一IDの体入スタッフの重複送信を拒否する", async () => {
    const value = fixture(1500);
    value.staffWork.push({ ...value.staffWork[0], dailyPayment: 0 });
    await expect(submitClosing(value, user)).rejects.toThrow("重複");
  });

  it("他端末で更新された日次は旧実額を保持していても上書きしない", async () => {
    memory.values.set(path, { ...saved(), updatedAt: "2026-09-09T13:00:00.000Z" });
    await expect(submitClosing(fixture(1500), user, timestamp)).rejects.toThrow("別の端末で更新されています。");
    expect(memory.transaction.mock.calls.some(([reference]) => reference.path.startsWith("history/"))).toBe(false);
  });

  it("日払いだけ変更して現金照合が不整合なデータを保存しない", async () => {
    const value = fixture(1503);
    value.cash = fixture(1500).cash;
    await expect(submitClosing(value, user)).rejects.toThrow("合計が現金照合と一致しません。");
    expect(memory.transaction.mock.calls.some(([reference]) => reference.path.startsWith("history/"))).toBe(false);
  });
});

describe("体入キャスト日払いの1円送信", () => {
  function castFixture(payment: number): DailyClosing {
    const value = fixture(payment);
    const row: DailyCast = { masterId: "cast-1", posCastId: "pos-cast-1", name: "体入キャスト", kind: "trial",
      startTime: "20:00", endTime: "21:15", hours: 1.25, hourlyRate: 1203,
      honShimeiCount: 0, banaiShimeiCount: 0, dohanCount: 0, dohanBack: 0, honShimeiSales: 0,
      jonaiExtensionSales: 0, drinkSales: 0, drinkAllocations: [], bottles: [], liquorCost: 0,
      beautyAllowance: 0, dailyPayment: payment, advancePayment: 0, transportFee: 0 };
    value.staffWork = [];
    value.staffDailyPaymentTotal = 0;
    value.casts = [row];
    value.posSnapshot.castWork = [{ castId: row.posCastId, castName: row.name, castType: "trial",
      startTime: row.startTime, endTime: row.endTime, hours: row.hours, isTrial: true, breakMinutes: 0 }];
    return value;
  }


  function beautyFixture(amount: number): DailyClosing {
    const value = castFixture(0);
    value.casts[0].kind = "regular"; value.casts[0].beautyAllowance = amount;
    value.posSnapshot.castWork[0].castType = "regular"; value.posSnapshot.castWork[0].isTrial = false;
    return value;
  }
  it.each(["same", "master", "pos"] as const)("旧在籍美容室手当は正規再取込の%s変更でも原本額を保持する", async (mode) => {
    const before = beautyFixture(500); before.status = "returned";
    memory.values.set(path, structuredClone(before)); memory.values.set("history", { [before.id]: before });
    const value = beautyFixture(500);
    if (mode === "master") value.casts[0].masterId = "corrected-cast";
    if (mode === "pos") { value.casts[0].posCastId = "corrected-pos"; value.posSnapshot.castWork[0].castId = "corrected-pos"; }
    await submitClosing(value, user, before.updatedAt);
    expect(memory.values.get(path)).toMatchObject({ casts: [{ beautyAllowance: 500 }] });
  });
  it("未送信の旧下書きの美容室手当は初回送信で維持する", async () => {
    await submitClosing(beautyFixture(500), user);
    expect(memory.values.get(path)).toMatchObject({ casts: [{ beautyAllowance: 500 }] });
  });
  it.each([[500, 0], [0, 500]])("旧日次の美容室額%s→%s変更は再送から行えない", async (oldAmount, newAmount) => {
    const before = beautyFixture(oldAmount); before.status = "returned";
    memory.values.set(path, structuredClone(before)); memory.values.set("history", { [before.id]: before });
    await expect(submitClosing(beautyFixture(newAmount), user, before.updatedAt)).rejects.toThrow("店舗作業の「美容室手当」");
    expect(memory.values.get(path)).toMatchObject({ casts: [{ beautyAllowance: oldAmount }] });
  });
  it.each(["same", "master", "pos"])("旧送迎は正規再取込の%s識別子変更でも保持して再送できる", async (mode) => {
    const before = castFixture(1503); before.status = "returned"; before.casts[0].transportFee = 500;
    memory.values.set(path, structuredClone(before)); memory.values.set("history", { [before.id]: before });
    const value = castFixture(1503); value.casts[0].transportFee = 500;
    if (mode === "master") value.casts[0].masterId = "corrected-cast";
    if (mode === "pos") { value.casts[0].posCastId = "corrected-pos"; value.posSnapshot.castWork[0].castId = "corrected-pos"; }
    await submitClosing(value, user, before.updatedAt);
    expect(memory.values.get(path)).toMatchObject({ casts: [{ transportFee: 500 }] });
  });
  it("未送信の旧下書きに入力済みの送迎代を初回送信で消さず保持する", async () => {
    const value = castFixture(1503); value.casts[0].transportFee = 500;
    await submitClosing(value, user);
    expect(memory.values.get(path)).toMatchObject({ casts: [{ transportFee: 500 }] });
  });
  it("送信済み原本の送迎代を日次再送から変更できない", async () => {
    const before = castFixture(1503); before.status = "returned"; before.casts[0].transportFee = 500;
    memory.values.set(path, structuredClone(before)); memory.values.set("history", { [before.id]: before });
    const value = castFixture(1503); value.casts[0].transportFee = 1000;
    await expect(submitClosing(value, user, before.updatedAt)).rejects.toThrow("店舗作業の「送迎」");
    expect(memory.values.get(path)).toMatchObject({ casts: [{ transportFee: 500 }] });
  });

  it("体入キャストの1503円日払いを10円へ丸めず保存する", async () => {
    const value = castFixture(1503);
    await submitClosing(value, user);
    expect(memory.values.get(path)).toMatchObject({ casts: [{ dailyPayment: 1503 }], cash: value.cash });
  });

  it("取消済み再体入日の新規送信は拒否し、登録された日別単価と当日の訂正を検証する", async () => {
    const value = castFixture(1503);
    const first = { name: "体入キャスト", status: "trial", trialDate: "2026-09-01", trialHourlyRate: 1203 };
    memory.values.set("casts/cast-1", first);
    await expect(submitClosing(value, user)).rejects.toThrow("体入登録が営業日と一致しません");
    memory.values.set("casts/cast-1", { ...first, trialDailyRates: { "2026-09-09": 2000 } });
    await expect(submitClosing(value, user)).rejects.toThrow("体入時給が登録内容と異なります");
    value.casts[0].trialRateCorrected = true;
    await submitClosing(value, user);
    expect(memory.values.get(path)).toMatchObject({ casts: [{ hourlyRate: 1203, trialRateCorrected: true }] });
  });

  it("在籍キャストの時給訂正フラグを拒否する", async () => {
    const value = beautyFixture(0);
    value.casts[0].trialRateCorrected = true;
    await expect(submitClosing(value, user)).rejects.toThrow("体入時給の訂正内容");
  });

  it("体入キャストの日払いに1円未満の端数を保存しない", async () => {
    await expect(submitClosing(castFixture(1503.75), user)).rejects.toThrow("体入即日支払いは1円単位で入力してください。");
    expect(memory.transaction.mock.calls.some(([reference]) => reference.path.startsWith("history/"))).toBe(false);
  });
});
