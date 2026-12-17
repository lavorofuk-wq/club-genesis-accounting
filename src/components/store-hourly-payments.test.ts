import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { User } from "firebase/auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DailyCast, DailyClosing, DailyStaffWork, PosClosingV3 } from "@/domain/gms";
import type { AccountingWorkspaceData } from "@/domain/month-accounting";
import { DailyPreview, StoreWork } from "./store-work";

const draft = vi.hoisted(() => ({
  values: {} as Record<string, unknown>,
  buttons: [] as Array<{ label: string; click: () => void }>,
  registrations: [] as Array<Parameters<typeof import("./trial-registration").TrialRegistration>[0]>,
  money: [] as Array<Parameters<typeof import("./ui").MoneyInput>[0]>,
  effects: [] as Array<() => void>,
  json: undefined as undefined | ((event: { currentTarget: { files: { text: () => Promise<string> }[]; value: string } }) => Promise<void>),
}));

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useEffect(callback: () => void) { draft.effects.push(callback); },
}));

vi.mock("./trial-registration", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./trial-registration")>();
  const react = await import("react");
  return {
    TrialRegistration(props: Parameters<typeof actual.TrialRegistration>[0]) {
      draft.registrations.push(props);
      return react.createElement(actual.TrialRegistration, props);
    },
  };
});

// このテストの取込対象は検証済みPOSデータ。JSON検証自体はドメインのテストで扱う。
vi.mock("@/domain/gms", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/domain/gms")>(),
  parsePosClosingV3: async (parsed: PosClosingV3) => parsed,
}));

// 店舗画面の実イベントをSSR間で再描画する。Firebaseへの通信・書込みは行わない。
vi.mock("./update-drafts", () => ({
  useRecoverableState<T>(key: string, initial: T | (() => T)) {
    if (!Object.hasOwn(draft.values, key)) draft.values[key] = typeof initial === "function" ? (initial as () => T)() : initial;
    return [draft.values[key] as T, (next: T | ((value: T) => T)) => {
      draft.values[key] = typeof next === "function" ? (next as (value: T) => T)(draft.values[key] as T) : next;
    }];
  },
  useUpdateDraftBusy() {},
}));

vi.mock("./ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ui")>();
  const react = await import("react");
  const collect = (value: import("react").ReactNode) => {
    if (Array.isArray(value)) { value.forEach(collect); return; }
    if (!react.isValidElement<{ children?: import("react").ReactNode; onClick?: () => void; type?: string; onChange?: typeof draft.json }>(value)) return;
    if (value.type === "input" && value.props.type === "file") draft.json = value.props.onChange;
    if (value.type === "button" && value.props.onClick && typeof value.props.children === "string") {
      draft.buttons.push({ label: value.props.children, click: value.props.onClick });
    }
    collect(value.props.children);
  };
  return {
    ...actual,
    MoneyInput(props: Parameters<typeof actual.MoneyInput>[0]) {
      draft.money.push(props);
      return react.createElement(actual.MoneyInput, props);
    },
    Card(props: Parameters<typeof actual.Card>[0]) {
      collect(props.children);
      return react.createElement(actual.Card, props);
    },
  };
});

const user = { uid: "hourly-payment-ui-test" } as User;
const businessDate = "2026-09-09";
const pos: PosClosingV3 = {
  schema: "club-genesis-pos-closing", schemaVersion: 3, businessDate, status: "closed",
  sales: { cashSales: 60000, cardSales: 0, totalSales: 60000 },
  customers: { groupCount: 0, totalCustomers: 0 }, nominations: { honShimeiCount: 0, jonaiCount: 0 },
  transactions: [], castSales: [], castWork: [], enteredCasts: [], exitedCasts: [], trialCasts: [],
  rosterSnapshot: { complete: true, capturedAt: `${businessDate}T19:00:00+09:00`, casts: [] },
  lifecycleEvents: [], submissionId: "hourly-submission", generatedAt: `${businessDate}T18:00:00.000Z`,
  checksumAlgorithm: "sha256", checksumCanonicalization: "recursive-key-sort-v1", checksum: "a".repeat(64),
};
const staff: DailyStaffWork = {
  staffId: "trial-staff", name: "体入スタッフ", kind: "trial", startTime: "20:00", endTime: "00:15",
  hours: 4.25, hourlyRate: 1507, dailyPayment: 6400,
};
const trialCast: DailyCast = {
  masterId: "trial-cast", posCastId: "pos-cast", name: "体入キャスト", kind: "trial",
  startTime: "20:00", endTime: "00:15", hours: 4.25, hourlyRate: 2007,
  honShimeiCount: 0, banaiShimeiCount: 0, dohanCount: 0, dohanBack: 0,
  honShimeiSales: 123450, jonaiExtensionSales: 45670, bottles: [],
  drinkSales: 0, drinkAllocations: [], liquorCost: 0, beautyAllowance: 0,
  dailyPayment: 8520, advancePayment: 321, transportFee: 500,
};
const data: AccountingWorkspaceData = {
  casts: [{ id: trialCast.masterId, name: trialCast.name, legalName: "", status: "trial", trialDate: businessDate,
    trialHourlyRate: 2007, hourlyRates: {}, note: "", createdAt: "", updatedAt: "" }],
  staff: [{ id: staff.staffId, name: staff.name, status: "trial", trialDate: businessDate,
    trialHourlyRate: staff.hourlyRate, note: "", createdAt: "", updatedAt: "" }],
  drivers: [], introducers: [], liquor: [], closings: [], adjustments: [],
  archivedCasts: [], archivedStaff: [], introducerEntryEvents: [], introducerDeletionCommits: [],
  introducerMonthEvents: [], monthStates: [], monthSnapshots: [], cashFloat: 200000,
};

function closing(patch: Partial<DailyClosing> = {}): DailyClosing {
  return {
    id: "daily_20260909", businessDate, status: "returned", submissionId: pos.submissionId,
    checksum: pos.checksum, sales: pos.sales, customers: pos.customers, nominations: pos.nominations,
    casts: [], staffWork: [staff], drivers: [], expenses: [], staffDailyPaymentTotal: staff.dailyPayment,
    dispatchStaffPayment: 0, dispatchCastPayment: 0, dispatchFee: 0, liquorDeliveryAmount: 0,
    cash: { ...pos.sales, cashFloat: 200000, expenseAndPaymentTotal: staff.dailyPayment,
      expectedClosingCash: 253600, cashProfit: 53600, actualClosingCash: 253600, difference: 0 },
    posSnapshot: pos, updatedAt: "2026-09-09T18:00:00.000Z", ...patch,
  };
}

function workflow(values: Record<string, unknown>, source?: DailyClosing) {
  if (source) draft.values["store.editing"] = source;
  const prefix = `store.workflow.${source?.id || "new"}`;
  Object.entries(values).forEach(([key, value]) => { draft.values[`${prefix}.${key}`] = value; });
  return prefix;
}

function render(source = data, busy = false) {
  draft.buttons = [];
  draft.effects = [];
  draft.registrations = [];
  draft.money = [];
  draft.json = undefined;
  const run = vi.fn(async () => true);
  const markup = renderToStaticMarkup(createElement(StoreWork, { data: source, user, busy, run }));
  expect(run).not.toHaveBeenCalled();
  return markup;
}

function click(label: string, index = 0) {
  const target = draft.buttons.filter((button) => button.label === label)[index];
  expect(target, `「${label}」ボタンがある`).toBeDefined();
  target.click();
}

function trialPos(): PosClosingV3 {
  return { ...pos, castWork: [{ castId: trialCast.posCastId, castName: trialCast.name, castType: "trial", isTrial: true,
    startTime: "20:00", endTime: "00:15", hours: 4.25, breakMinutes: 0 }] };
}

beforeEach(() => { draft.values = {}; draft.buttons = []; });

describe("営業日作成からの体入登録と再照合", () => {
  const repeatData = {
    ...data,
    casts: [{ ...data.casts[0], trialDate: "2026-09-01", trialDailyRates: { [businessDate]: 2500 } }],
    staff: [{ ...data.staff[0], trialDate: "2026-09-01", trialDailyRates: { [businessDate]: 1703 } }],
  };
  const castResult = { sourceId: trialCast.posCastId, id: trialCast.masterId, name: trialCast.name, rate: 2500 };
  const staffResult = { id: staff.staffId, name: staff.name, rate: 1703, startTime: "20:00", endTime: "00:15" };
  const flush = () => draft.effects.forEach((callback) => callback());
  async function importClosing(source: PosClosingV3) {
    expect(draft.json).toBeDefined();
    await draft.json!({ currentTarget: { files: [{ text: async () => JSON.stringify(source) }], value: "test.json" } });
  }

  it("再体入日のJSON取込で1人だけ一致する場合は当日の時給で自動照合する", async () => {
    const prefix = workflow({});
    render(repeatData);
    await importClosing(trialPos());
    expect(draft.values[`${prefix}.mapping`]).toEqual({ [trialCast.posCastId]: trialCast.masterId });
    expect(render(repeatData)).not.toContain("体入キャスト登録");
    click("照合を確定して店舗データ作成へ");
    expect(draft.values[`${prefix}.castRows`]).toMatchObject([{ hourlyRate: 2500, dailyPayment: 10625 }]);
  });

  it("同日同名のPOS行を勝手に同じ人に割り当てず、重複した照合では確定しない", async () => {
    const prefix = workflow({});
    const source = trialPos();
    source.castWork.push({ ...source.castWork[0], castId: "second" });
    render(repeatData);
    await importClosing(source);
    expect(draft.values[`${prefix}.mapping`]).toEqual({});
    expect(render(repeatData)).toContain("POS ID: second");
    expect(draft.registrations[0].targets).toHaveLength(2);
    workflow({ mapping: { [trialCast.posCastId]: trialCast.masterId, second: trialCast.masterId } });
    expect(render(repeatData)).toContain("同じ体入キャストを複数のPOS行に割り当てることはできません");
    click("照合を確定して店舗データ作成へ");
    expect(draft.values[`${prefix}.stage`]).toBe("json");
  });

  it("本人を特定できない同日同名のマスタが2件なら選択を待つ", async () => {
    const prefix = workflow({});
    const source = { ...repeatData, casts: [...repeatData.casts, { ...repeatData.casts[0], id: "other-cast" }] };
    render(source);
    await importClosing(trialPos());
    expect(draft.values[`${prefix}.mapping`]).toEqual({});
    expect(render(source)).toContain("ID: other-cast");
  });

  it("登録成功後に最新版の1人だけを照合し、在籍・派遣・入力済みの特別原価を維持する", () => {
    const source = trialPos();
    source.castWork.push({ ...source.castWork[0], castId: "regular", castType: "regular", isTrial: false },
      { ...source.castWork[0], castId: "dispatch", castType: "trial" });
    const prefix = workflow({ pos: source, mapping: { regular: "registered", dispatch: "dispatch" }, specialCosts: { bottle: 5432 } });
    const before = { ...data, casts: [] };
    const markup = render(before);
    expect(markup.indexOf("体入キャスト登録")).toBeGreaterThan(markup.indexOf("キャストデータ照合"));
    expect(draft.registrations[0]).toMatchObject({ kind: "cast", businessDate, targets: [{ id: trialCast.posCastId, name: trialCast.name }] });
    draft.registrations[0].onRegistered(castResult);
    render(before, true); flush();
    expect(draft.values[`${prefix}.mapping`]).toEqual({ regular: "registered", dispatch: "dispatch" });
    render(repeatData); flush();
    expect(draft.values[`${prefix}.mapping`]).toEqual({ regular: "registered", dispatch: "dispatch", [trialCast.posCastId]: trialCast.masterId });
    expect(draft.values[`${prefix}.specialCosts`]).toEqual({ bottle: 5432 });
    expect(render(repeatData)).not.toContain("体入キャスト登録");
  });

  it("登録中に別のPOS行・営業日へ変わった場合は結果を誤転記しない", () => {
    const prefix = workflow({ pos: trialPos() });
    render({ ...data, casts: [] });
    draft.registrations[0].onRegistered(castResult);
    workflow({ pos: { ...trialPos(), businessDate: "2026-09-01", submissionId: "other" } });
    render(repeatData); flush();
    expect(draft.values[`${prefix}.mapping`]).toEqual({});
    expect(draft.values[`${prefix}.pendingTrial`]).toBeNull();
  });

  it("勤務時間を指定して再体入スタッフを1件だけ追加し、別の入力と日払いを維持する", () => {
    const other = { ...staff, name: "在籍者", staffId: "other-staff", kind: "regular" };
    const prefix = workflow({ pos, stage: "details", staffWork: [other], staffStart: "21:00", staffId: other.staffId });
    const markup = render({ ...data, staff: [] });
    expect(markup.indexOf("体入スタッフ登録")).toBeGreaterThan(markup.indexOf("スタッフ勤務・日払い"));
    expect(markup.indexOf("体入スタッフ登録")).toBeLessThan(markup.indexOf("社員日払い"));
    draft.registrations[0].onRegistered(staffResult);
    render(repeatData); flush();
    expect(draft.values[`${prefix}.staffWork`]).toEqual([other, { ...staff, hourlyRate: 1703, dailyPayment: 7237 }]);
    expect(draft.values[`${prefix}.staffStart`]).toBe("21:00");
    expect(draft.values[`${prefix}.staffId`]).toBe("other-staff");
    render(repeatData);
    draft.registrations[0].onRegistered({ ...staffResult, endTime: "01:00" });
    render(repeatData); flush();
    expect(draft.values[`${prefix}.staffWork`]).toEqual([other, { ...staff, hourlyRate: 1703, dailyPayment: 7237 }]);
  });

  it("社員は登録結果が同じID・名前でもスタッフ勤務へ入れない", () => {
    const prefix = workflow({ pos, stage: "details" });
    render({ ...data, staff: [] });
    draft.registrations[0].onRegistered(staffResult);
    render({ ...repeatData, staff: [{ ...repeatData.staff[0], employmentType: "employee" }] }); flush();
    expect(draft.values[`${prefix}.staffWork`]).toEqual([]);
  });

  it("送信前に体入時給を直しても支払実績は変えず、再照合や勤務変更を経ても手入力値を保持する", () => {
    const prefix = workflow({ stage: "details", pos: trialPos(), mapping: { [trialCast.posCastId]: trialCast.masterId },
      castRows: [trialCast], castRowsSourcePos: trialPos(), staffWork: [staff], staffId: staff.staffId, staffEnd: "01:15" });
    render();
    draft.money.find((field) => field.value === trialCast.hourlyRate)!.onChange(2200);
    draft.money.find((field) => field.value === staff.hourlyRate)!.onChange(1800);
    expect(draft.values[`${prefix}.castRows`]).toMatchObject([{ hourlyRate: 2200, trialRateCorrected: true, dailyPayment: trialCast.dailyPayment }]);
    expect(draft.values[`${prefix}.staffWork`]).toMatchObject([{ hourlyRate: 1800, dailyPayment: staff.dailyPayment }]);
    render();
    const payment = draft.money.find((field) => field.value === staff.dailyPayment)!;
    expect(payment.disabled).toBe(false);
    payment.onChange(7000);
    render(); click("追加");
    expect(draft.values[`${prefix}.staffWork`]).toMatchObject([{ hourlyRate: 1800, hours: 5.25, dailyPayment: 7000 }]);
    click("入力を保持してキャスト照合へ戻る");
    render(); click("照合を確定して店舗データ作成へ");
    expect(draft.values[`${prefix}.castRows`]).toMatchObject([{ hourlyRate: 2200, trialRateCorrected: true, dailyPayment: trialCast.dailyPayment }]);
  });

  it("差戻し時に修正した体入時給・日払いを保持し、0円時給では現金照合へ進めない", () => {
    const original = closing({ posSnapshot: trialPos(), casts: [trialCast] });
    const prefix = workflow({}, original);
    render();
    draft.money.find((field) => field.value === trialCast.hourlyRate)!.onChange(0);
    render(); click("店舗データを確認して現金照合へ");
    expect(draft.values[`${prefix}.stage`]).toBe("details");
    draft.money.find((field) => field.value === 0 && field.min === 1)!.onChange(2500);
    draft.money.find((field) => field.value === staff.hourlyRate)!.onChange(1650);
    draft.money.find((field) => field.value === staff.dailyPayment)!.onChange(7012);
    render(); click("店舗データを確認して現金照合へ");
    expect(draft.values[`${prefix}.stage`]).toBe("cash");
    expect(draft.values[`${prefix}.castRows`]).toMatchObject([{ hourlyRate: 2500, trialRateCorrected: true, dailyPayment: trialCast.dailyPayment }]);
    expect(draft.values[`${prefix}.staffWork`]).toMatchObject([{ hourlyRate: 1650, dailyPayment: 7012 }]);
    expect(original.staffWork).toEqual([staff]);
    expect(original.casts).toEqual([trialCast]);
  });
});

describe("社員の日払い入力", () => {
  it("社員は勤務の選択肢に含めず、金額だけで追加して現金から一度だけ引く", () => {
    const source = structuredClone(data);
    source.staff.push({ id: "employee", employmentType: "employee", name: "社員テスト", status: "active", hiredAt: "2026-09-01", note: "", createdAt: "", updatedAt: "" });
    const prefix = workflow({ pos, stage: "details", employeeId: "employee", employeeAmount: 2500 });
    let markup = render(source);
    const hourlySection = markup.split("<h3>スタッフ勤務・日払い</h3>")[1].split("<h3>社員日払い</h3>")[0];
    expect(hourlySection).not.toContain("社員テスト");
    const employeeSection = markup.split("<h3>社員日払い</h3>")[1].split("<h3>送迎ドライバー・日払い</h3>")[0];
    expect(employeeSection).toContain("社員テスト");
    expect(employeeSection).not.toContain('type="time"');
    click("社員日払いを追加"); render(source);
    expect(draft.values[`${prefix}.employeePayments`]).toEqual([{ staffId: "employee", name: "社員テスト", dailyPayment: 2500 }]);
    expect(draft.values[`${prefix}.staffWork`]).toEqual([]);
    click("店舗データを確認して現金照合へ");
    markup = render(source);
    expect(markup).toContain('<td>社員日払い</td><td>￥2,500</td>');
    expect(markup).toContain("￥257,500");
    expect(source.closings).toEqual([]);
  });

  it("再編集では社員マスタがなくても保存済みの氏名・日払いを復元して表示する", () => {
    const payment = { staffId: "deleted-employee", name: "保存時の社員名", dailyPayment: 7100 };
    const saved = closing({ employeePayments: [payment] });
    const prefix = workflow({}, saved);
    const before = structuredClone(saved);
    const markup = render();
    expect(markup).toContain("保存時の社員名");
    expect(draft.values[`${prefix}.employeePayments`]).toEqual([payment]);
    const preview = renderToStaticMarkup(createElement(DailyPreview, { closing: saved }));
    expect(preview).toContain("社員日払い");
    expect(preview).toContain("保存時の社員名");
    expect(preview).toContain("￥7,100");
    expect(saved).toEqual(before);
  });
});

describe("入店取消済みの在籍照合", () => {
  const savedCast: DailyCast = { ...trialCast, kind: "regular", masterId: "old-active" };
  const savedPos: PosClosingV3 = { ...trialPos(), castWork: trialPos().castWork.map((work) => ({
    ...work, castType: "regular", isTrial: false,
  })) };
  const archived = { ...data.casts[0], id: savedCast.masterId, status: "active" as const, hiredAt: businessDate, deletedAt: businessDate };
  const original = closing({ casts: [savedCast], posSnapshot: savedPos });

  it.each(["returned", "withdrawn"] as const)("再編集（%s）で取消済みIDを再利用せず、JSONの訂正方法を案内する", (status) => {
    const source = { ...original, status };
    const prefix = workflow({}, source);
    const markup = render({ ...data, archivedCasts: [{ ...archived, entryCancelledAt: businessDate }], closings: [source] });

    expect(markup).toContain("入店取消済みの在籍キャストです。");
    expect(markup).toContain("POSで勤務区分を訂正し、再出力した同じ営業日のJSONを取り込んでください。");
    expect(markup).not.toContain("保存済み照合を使用");
    expect(markup).toContain('disabled="">照合を確定して店舗データ作成へ</button>');
    click("照合を確定して店舗データ作成へ");
    expect(draft.values[`${prefix}.castRows`]).toEqual([savedCast]);
  });

  it("通常の論理削除済みマスタは保存済み照合を再編集で引き続き使える", () => {
    const prefix = workflow({ stage: "json" }, original);
    const markup = render({ ...data, archivedCasts: [archived], closings: [original] });

    expect(markup).toContain("保存済み照合を使用");
    expect(markup).not.toContain("入店取消済みの在籍キャストです。");
    click("照合を確定して店舗データ作成へ");
    expect(draft.values[`${prefix}.stage`]).toBe("details");
    expect(draft.values[`${prefix}.castRows`]).toEqual([expect.objectContaining({ masterId: savedCast.masterId, dailyPayment: savedCast.dailyPayment })]);
  });
});

describe("店舗の時給1円単位と支払実績保全", () => {
  it("新規の体入スタッフ即日額は日別時給額の1円未満を切り捨てる", () => {
    const prefix = workflow({ stage: "details", pos, staffId: staff.staffId, staffStart: "20:00", staffEnd: "00:15" });
    render();
    click("追加");
    expect(draft.values[`${prefix}.staffWork`]).toEqual([{ ...staff, dailyPayment: 6404 }]);
  });

  it("再編集中でも元の記録にいない体入スタッフは1円単位で初期計算する", () => {
    const source = closing({ staffWork: [] });
    const prefix = workflow({ staffId: staff.staffId, staffStart: "20:00", staffEnd: "00:15" }, source);
    render();
    click("追加");
    expect(draft.values[`${prefix}.staffWork`]).toEqual([{ ...staff, dailyPayment: 6404 }]);
  });

  it.each([6400, 6404])("体入スタッフの再編集で保存済み日払い%d円を丸め直さない", (dailyPayment) => {
    const source = closing({ staffWork: [{ ...staff, dailyPayment }] });
    const before = structuredClone(source);
    const prefix = workflow({}, source);
    const markup = render();
    expect((draft.values[`${prefix}.staffWork`] as DailyStaffWork[])[0].dailyPayment).toBe(dailyPayment);
    expect(markup).toContain("保存済みの日払い額を保持");
    expect(draft.values[`${prefix}.actualCash`]).toBe(0);
    expect(source).toEqual(before);
  });

  it("保存済みスタッフの勤務を追加し直しても、現在入力中の日払い修正額を保持する", () => {
    const source = closing();
    const prefix = workflow({ staffId: staff.staffId, staffStart: "20:00", staffEnd: "01:15",
      staffWork: [{ ...staff, dailyPayment: 6001 }] }, source);
    render();
    click("追加");
    expect((draft.values[`${prefix}.staffWork`] as DailyStaffWork[])[0]).toMatchObject({ hours: 5.25, dailyPayment: 6001 });
  });

  it("保存済みスタッフを削除して再追加しても、元の記録済み日払いへ戻せる", () => {
    const source = closing();
    const prefix = workflow({ staffId: staff.staffId, staffStart: "20:00", staffEnd: "01:15", staffWork: [] }, source);
    render();
    click("追加");
    expect((draft.values[`${prefix}.staffWork`] as DailyStaffWork[])[0]).toMatchObject({ hours: 5.25, dailyPayment: 6400 });
  });

  it("新規未送信の在籍スタッフを追加し直しても入力済み日払いを保持する", () => {
    const regular = { ...staff, kind: "regular" as const, dailyPayment: 5000, hourlyRate: 1400 };
    const source = { ...data, staff: [{ ...data.staff[0], status: "active" as const, hiredAt: "2026-09-01",
      hourlyRate: 1200, hourlyRates: { "2026-09": 1400, "2026-10": 1500 } }] };
    const prefix = workflow({ stage: "details", pos, staffId: staff.staffId, staffStart: "20:00", staffEnd: "01:15", staffWork: [regular] });
    render(source);
    click("追加");
    expect((draft.values[`${prefix}.staffWork`] as DailyStaffWork[])[0]).toMatchObject({ hours: 5.25, hourlyRate: 1400, dailyPayment: 5000 });
  });

  it("スタッフ追加は営業月の月度時給を使い、翌月の設定を先取りしない", () => {
    const source = { ...data, staff: [{ ...data.staff[0], status: "active" as const, hiredAt: "2026-09-01",
      hourlyRate: 1200, hourlyRates: { "2026-09": 1400, "2026-10": 1500 } }] };
    const prefix = workflow({ stage: "details", pos, staffId: staff.staffId, staffStart: "20:00", staffEnd: "00:15" });
    render(source);
    click("追加");
    expect((draft.values[`${prefix}.staffWork`] as DailyStaffWork[])[0]).toMatchObject({ hourlyRate: 1400, hours: 4.25 });
  });

  it("共通フォームの月度時給変更だけでは保存済み勤務単価と日払いを変更しない", () => {
    const regular = { ...staff, kind: "regular" as const, hourlyRate: 1200, dailyPayment: 5000 };
    const initial = closing({ staffWork: [regular] });
    const source = { ...data, staff: [{ ...data.staff[0], status: "active" as const, hiredAt: "2026-09-01",
      hourlyRate: 1200, hourlyRates: { "2026-09": 1400 } }] };
    const prefix = workflow({}, initial);
    const markup = render(source);
    expect(markup).toContain("登録時時給");
    expect(markup).toContain("月度時給で給与計算します");
    expect(draft.values[`${prefix}.staffWork`]).toEqual([regular]);
    expect(initial.staffWork).toEqual([regular]);
  });

  it("日次プレビューは保存時の単価であることを明示する", () => {
    const markup = renderToStaticMarkup(createElement(DailyPreview, { closing: closing() }));
    expect(markup).toContain("登録時時給");
    expect(markup).toContain("月度時給で給与計算します");
    expect(markup).toContain("1,507");
  });

  it("8月以前の保存済み勤務を再追加しても月度時給を逆適用しない", () => {
    const regular = { ...staff, kind: "regular" as const, hourlyRate: 1200, dailyPayment: 5000 };
    const previousPos = { ...pos, businessDate: "2026-08-31" };
    const initial = closing({ businessDate: previousPos.businessDate, posSnapshot: previousPos, staffWork: [regular] });
    const source = { ...data, staff: [{ ...data.staff[0], status: "active" as const, hiredAt: "2026-08-01",
      hourlyRate: 1400, hourlyRates: { "2026-09": 1500 } }] };
    const prefix = workflow({ staffId: staff.staffId, staffStart: "20:00", staffEnd: "01:15" }, initial);
    render(source);
    click("追加");
    expect((draft.values[`${prefix}.staffWork`] as DailyStaffWork[])[0]).toMatchObject({ hours: 5.25, hourlyRate: 1200, dailyPayment: 5000 });
  });

  it("8月以前の新規勤務は旧単価を使用し9月の月度単価を使用しない", () => {
    const source = { ...data, staff: [{ ...data.staff[0], status: "active" as const, hiredAt: "2026-08-01",
      hourlyRate: 1200, hourlyRates: { "2026-09": 1400 } }] };
    const prefix = workflow({ stage: "details", pos: { ...pos, businessDate: "2026-08-31" }, staffId: staff.staffId,
      staffStart: "20:00", staffEnd: "00:15" });
    render(source);
    click("追加");
    expect((draft.values[`${prefix}.staffWork`] as DailyStaffWork[])[0]).toMatchObject({ hourlyRate: 1200 });
  });

  it.each(["0円時給", "不正な時刻", "適用前月", "8月以前の旧単価不明"])("%sのスタッフ勤務は追加しない", (scenario) => {
    const source: AccountingWorkspaceData = { ...data, staff: [{ ...data.staff[0], status: "active" as const, hiredAt: "2026-08-01",
      hourlyRate: scenario === "8月以前の旧単価不明" ? undefined : 1200,
      hourlyRates: scenario === "0円時給" ? { "2026-09": 0 } : { "2026-10": 1400 } }] };
    const prefix = workflow({ stage: "details", pos: scenario === "8月以前の旧単価不明" ? { ...pos, businessDate: "2026-08-31" } : pos,
      staffId: staff.staffId, staffStart: scenario === "不正な時刻" ? "25:00" : "20:00", staffEnd: "02:00" });
    render(source);
    click("追加");
    expect(draft.values[`${prefix}.staffWork`]).toEqual([]);
  });

  it("新規未送信の体入スタッフは時刻変更後の給与全額を即日額へ反映する", () => {
    const prefix = workflow({ stage: "details", pos, staffId: staff.staffId, staffStart: "20:00", staffEnd: "01:15", staffWork: [staff] });
    render();
    click("追加");
    expect((draft.values[`${prefix}.staffWork`] as DailyStaffWork[])[0]).toMatchObject({ hours: 5.25, hourlyRate: 1507, dailyPayment: 7911 });
  });

  it("体入キャスト日払いは1円入力を許容し、現金照合へ進んでも既存整数額を変えない", () => {
    const prefix = workflow({ stage: "details", pos: trialPos(), mapping: { "pos-cast": "trial-cast" },
      castRows: [{ ...trialCast, dailyPayment: 8529 }], actualCash: 251471 });
    const markup = render();
    expect(markup).toMatch(/<input[^>]*step="1"[^>]*value="8529"/);
    click("店舗データを確認して現金照合へ");
    expect((draft.values[`${prefix}.castRows`] as DailyCast[])[0]).toMatchObject({ dailyPayment: 8529, honShimeiSales: 123450, jonaiExtensionSales: 45670, advancePayment: 321, transportFee: 500 });
    expect(draft.values[`${prefix}.actualCash`]).toBe(251471);
    expect(draft.values[`${prefix}.stage`]).toBe("cash");
  });

  it("再編集JSON照合は体入キャストの旧10円支払額を新しい1円初期額へ置換しない", () => {
    const source = closing({ casts: [trialCast], staffWork: [], posSnapshot: trialPos() });
    const prefix = workflow({ stage: "json" }, source);
    render();
    click("照合を確定して店舗データ作成へ");
    expect((draft.values[`${prefix}.castRows`] as DailyCast[])[0].dailyPayment).toBe(8520);
    expect(draft.values[`${prefix}.actualCash`]).toBe(0);
  });

  it("新規未送信の体入キャスト自動初期額は、照合時に最新時給で1円単位へ再算出する", () => {
    const prefix = workflow({ stage: "json", pos: trialPos(), mapping: { "pos-cast": "trial-cast" },
      castRows: [{ ...trialCast, hourlyRate: 2000, dailyPayment: 8500 }], castRowsSourcePos: trialPos() });
    render();
    click("照合を確定して店舗データ作成へ");
    expect((draft.values[`${prefix}.castRows`] as DailyCast[])[0].dailyPayment).toBe(8529);
  });

  it("新規日次は営業月の体入時給と紹介者を使い、同じ勤務の再編集は保存値を維持する", () => {
    const introducer: NonNullable<DailyCast["introducer"]> = {
      id: "intro", name: "紹介者", feeType: "sales10",
      attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
      attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
    };
    const monthlyData = { ...data,
      casts: [{ ...data.casts[0], trialHourlyRates: { "2026-09": 2_500, "2026-10": 3_500 },
        monthlyIntroducers: { "2026-09": introducer, "2026-10": false as const } }],
      introducers: [{ ...introducer, attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
        note: "", createdAt: "", updatedAt: "" }],
    };
    const prefix = workflow({ stage: "json", pos: trialPos(), mapping: { "pos-cast": "trial-cast" } });
    render(monthlyData);
    click("照合を確定して店舗データ作成へ");
    expect((draft.values[`${prefix}.castRows`] as DailyCast[])[0]).toMatchObject({
      hourlyRate: 2_500, dailyPayment: 10_625, introducer,
    });

    const original = closing({ casts: [trialCast], staffWork: [], posSnapshot: trialPos() });
    const editingPrefix = workflow({ stage: "json" }, original);
    render(monthlyData);
    click("照合を確定して店舗データ作成へ");
    const restored = (draft.values[`${editingPrefix}.castRows`] as DailyCast[])[0];
    expect(restored).toMatchObject({ hourlyRate: trialCast.hourlyRate, dailyPayment: trialCast.dailyPayment });
    expect(restored.introducer).toBeUndefined();
  });
});
