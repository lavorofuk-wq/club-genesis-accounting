import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { User } from "firebase/auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountingWorkspaceData } from "@/domain/month-accounting";
import type { CastRecord, DailyCast, DailyClosing, IntroducerRecord } from "@/domain/gms";
import { resolveEntryPlan } from "@/domain/entry-installments";

const drafts = vi.hoisted(() => new Map<string, unknown>());
type IntroducerSelect = { value: string; onChange: (event: { target: { value: string } }) => void };
const castForm = vi.hoisted(() => ({
  buttons: new Map<string, () => void | Promise<void>>(),
  submit: undefined as undefined | ((event: { preventDefault: () => void }) => Promise<void>),
  introducer: undefined as IntroducerSelect | undefined,
}));
vi.mock("./update-drafts", () => ({
  useRecoverableState<T>(key: string, initial: T | (() => T)) {
    if (!drafts.has(key)) drafts.set(key, typeof initial === "function" ? (initial as () => T)() : initial);
    return [drafts.get(key) as T, (next: T) => drafts.set(key, next)];
  },
  useUpdateDraftBusy: () => undefined,
}));
vi.mock("@/lib/firebase/repository", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/firebase/repository")>(),
  saveCast: vi.fn(async () => "saved"), convertTrialCast: vi.fn(async () => "saved"), cancelCastConversion: vi.fn(async () => undefined),
}));
vi.mock("./ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ui")>();
  const collectButtons = (node: ReactNode) => {
    if (Array.isArray(node)) { node.forEach(collectButtons); return; }
    if (!isValidElement<{ children?: ReactNode; onClick?: () => void | Promise<void> }>(node)) return;
    if (node.type === "button" && node.props.onClick && typeof node.props.children === "string") {
      castForm.buttons.set(node.props.children, node.props.onClick);
    }
    collectButtons(node.props.children);
  };
  return {
    ...actual,
    Table(props: Parameters<typeof actual.Table>[0]) {
      collectButtons(props.children);
      return createElement(actual.Table, props);
    },
    Modal(props: Parameters<typeof actual.Modal>[0]) {
      if (isValidElement<{ onSubmit?: typeof castForm.submit }>(props.children)) castForm.submit = props.children.props.onSubmit;
      return createElement(actual.Modal, props);
    },
    Field(props: Parameters<typeof actual.Field>[0]) {
      if (props.label.endsWith("月度の紹介者") && isValidElement<IntroducerSelect>(props.children) && props.children.type === "select") {
        castForm.introducer = props.children.props;
      }
      return createElement(actual.Field, props);
    },
  };
});
import { CommonForms } from "./common-forms";
import { AccountingForms } from "./accounting-forms";
import { cancelCastConversion, convertTrialCast, saveCast } from "@/lib/firebase/repository";

const user = { uid: "test-user" } as User;
const data: AccountingWorkspaceData = {
  casts: [], staff: [], drivers: [], introducers: [], liquor: [], closings: [], adjustments: [], cashFloat: 200_000,
  archivedCasts: [], archivedStaff: [], introducerEntryEvents: [], introducerDeletionCommits: [], introducerMonthEvents: [], monthStates: [], monthSnapshots: [],
};
const run = vi.fn(async () => true);
beforeEach(() => { drafts.clear(); vi.clearAllMocks(); });

describe("common/accounting form recovery", () => {
  it("restores cast edit, original revision, selected pay month and rate without saving", () => {
    drafts.set("common.casts.editing", { id: "cast-1", updatedAt: "original-revision", status: "active", name: "退避キャスト", legalName: "本名", hourlyRates: {} });
    drafts.set("common.casts.month", "2026-08");
    drafts.set("common.casts.rate", 3470);
    const markup = renderToStaticMarkup(createElement(CommonForms, { section: "casts", data, user, busy: false, run }));
    expect(markup).toContain("退避キャスト");
    expect(markup).toContain("2026-08");
    expect(markup).toContain('value="3470"');
    expect(drafts.get("common.casts.editing")).toMatchObject({ updatedAt: "original-revision" });
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ["staff", { status: "trial", name: "退避スタッフ", trialHourlyRate: 1570, trialDate: "2026-09-02" }, "退避スタッフ"],
    ["drivers", { status: "active", name: "退避ドライバー", dailyRate: 9070 }, "退避ドライバー"],
    ["introducers", { name: "退避紹介者", feeType: "sales10", attendanceAdvisoryEnabled: true }, "退避紹介者"],
    ["liquor", { kind: "keepBottle", name: "退避ボトル", salePrice: 12000, costPrice: 4500 }, "退避ボトル"],
  ] as const)("restores %s input without mutating Firebase", (section, editing, expected) => {
    drafts.set(`common.${section}.editing`, editing);
    const markup = renderToStaticMarkup(createElement(CommonForms, { section, data, user, busy: false, run }));
    expect(markup).toContain(expected);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([undefined, 190000, 200000])("つり銭の退避入力を保ち、変更元が異なるか不明な場合に再確認を求める（変更元 %s）", (base) => {
    drafts.set("common.cash.amount", 256000);
    if (base !== undefined) drafts.set("common.cash.base", base);
    const markup = renderToStaticMarkup(createElement(CommonForms, { section: "cash", data, user, busy: false, run }));
    expect(markup).toContain('value="256000"');
    expect(markup.includes("現在の設定額を確認しました")).toBe(base !== data.cashFloat);
    expect(/<button[^>]*disabled[^>]*>保存<\/button>/.test(markup)).toBe(base !== data.cashFloat);
    expect(run).not.toHaveBeenCalled();
  });

  it("restores the selected month, expense inputs and original monthly revision", () => {
    drafts.set("accounting.monthly.month", "2026-08");
    drafts.set("accounting.monthly.adjustments", {
      month: "2026-08", revision: 3, withholdingByCast: {}, staffSalesAllowance: {}, staffBottleAllowance: {}, driverRemoteAllowance: {},
      fixedExpenses: [{ id: "expense", account: "退避固定費", amount: 21700 }], cardFee: 3890, legacyBottleClassifications: {},
    });
    const markup = renderToStaticMarkup(createElement(AccountingForms, { section: "expenses", data, user, busy: false, run }));
    expect(markup).toContain('value="2026-08"');
    expect(markup).toContain("退避固定費");
    expect(markup).toContain('value="21700"');
    expect(markup).toContain('value="3890"');
    expect(drafts.get("accounting.monthly.adjustments")).toMatchObject({ revision: 3 });
    expect(run).not.toHaveBeenCalled();
  });
});


it("入店顧問料を0にした編集欄は空欄にせず0を表示する", () => {
  drafts.set("common.casts.editing", { id: "cast-1", status: "active", name: "花子", legalName: "山田花子",
    hiredAt: "2026-09-01", introducerId: "intro-1", entryAdvisoryFee: 0, hourlyRates: { "2026-09": 3000 } });
  drafts.set("common.casts.month", "2026-09");
  const introducer = { id: "intro-1", name: "紹介者", feeType: "sales10" as const, attendanceAdvisoryEnabled: false,
    entryAdvisoryEnabled: true, note: "", createdAt: "2026-09-01", updatedAt: "2026-09-01" };
  const markup = renderToStaticMarkup(createElement(CommonForms, { section: "casts", data: { ...data, introducers: [introducer] }, user, busy: false, run }));
  expect(markup).toMatch(/入店顧問料<[^>]*><input[^>]*value="0"/);
});

it("退店者を過去の在籍月にその月の時給と紹介者で表示する", () => {
  const cast = {
    id: "cast-1", status: "departed" as const, name: "花子", legalName: "山田花子", hiredAt: "2026-10-01", departedAt: "2026-11-01",
    hourlyRates: { "2026-10": 3500, "2026-11": 4400 }, note: "", createdAt: "2026-10-01", updatedAt: "2026-11-01",
    monthlyIntroducers: { "2026-10": { id: "intro-1", name: "10月の紹介者", feeType: "sales10" as const, attendanceAdvisoryFee: 0, entryAdvisoryFee: 0 } },
  };
  drafts.set("common.casts.month", "2026-10");
  const props = { section: "casts" as const, data: { ...data, casts: [cast] }, user, busy: false, run };
  const october = renderToStaticMarkup(createElement(CommonForms, props));
  expect(october).toContain("在籍キャスト<b>1</b>");
  expect(october).toContain("退店キャスト<b>0</b>");
  expect(october).toContain("3,500");
  expect(october).toContain("10月の紹介者");
  expect(october).not.toContain(">退店</button>");

  drafts.set("common.casts.month", "2026-11");
  drafts.set("common.casts.tab", "departed");
  const november = renderToStaticMarkup(createElement(CommonForms, props));
  expect(november).toContain("在籍キャスト<b>0</b>");
  expect(november).toContain("退店キャスト<b>1</b>");
  expect(november).toContain("4,400");

  drafts.set("common.casts.month", "2026-12");
  const december = renderToStaticMarkup(createElement(CommonForms, props));
  expect(december).toContain("退店キャスト<b>0</b>");
  expect(december).not.toContain("花子");
});

describe("体入と在籍で共有する月度紹介者", () => {
  const month = "2026-10";
  const intro = (id: string, name: string): IntroducerRecord => ({
    id, name, feeType: "sales10", attendanceAdvisoryEnabled: false, entryAdvisoryEnabled: false,
    note: "", createdAt: "2026-10-01", updatedAt: "2026-10-01",
  });
  const terms = (record: IntroducerRecord): NonNullable<DailyCast["introducer"]> => ({
    id: record.id, name: record.name, feeType: record.feeType, attendanceAdvisoryFee: 0, entryAdvisoryFee: 0,
  });
  const first = intro("intro-a", "在籍側の紹介者");
  const next = intro("intro-b", "変更先の紹介者");
  const old = intro("intro-trial", "体入時の紹介者");
  const trial: CastRecord = {
    id: "trial-cast", status: "trial", name: "花子", legalName: "山田花子", trialDate: `${month}-01`, convertedToCastId: "member-cast",
    hourlyRates: {}, trialHourlyRate: 3000, monthlyIntroducers: { [month]: terms(old) }, note: "", createdAt: `${month}-01`, updatedAt: `${month}-01`,
  };
  const member: CastRecord = {
    id: "member-cast", status: "departed", name: trial.name, legalName: trial.legalName, hiredAt: `${month}-02`, departedAt: `${month}-12`,
    convertedFromTrialId: trial.id, hourlyRates: { [month]: 4000 }, monthlyIntroducers: { [month]: terms(first) },
    note: "在籍の備考", createdAt: `${month}-02`, updatedAt: `${month}-12`,
  };
  const render = (active = member) => {
    castForm.buttons.clear(); castForm.submit = undefined; castForm.introducer = undefined;
    return renderToStaticMarkup(createElement(CommonForms, {
      section: "casts", data: { ...data, casts: [trial, active], introducers: [first, next, old] }, user, busy: false,
      run: async (action) => { await action(); return true; },
    }));
  };

  beforeEach(() => { drafts.set("common.casts.month", month); drafts.set("common.casts.tab", "trial"); });

  it.each([next.id, ""])("体入側の紹介者変更を在籍IDへ1回だけ保存する（%s）", async (selected) => {
    const listing = render();
    expect(listing).toContain(first.name);
    expect(listing).not.toContain(old.name);
    expect(castForm.buttons.has("紹介者変更")).toBe(true);
    castForm.buttons.get("紹介者変更")!();
    const form = render();
    expect(castForm.introducer?.value).toBe(first.id);
    expect(form).toContain("未確定月は対象月全体に選択した紹介者を適用します。");
    expect(form).not.toContain("月度の体入時給");
    castForm.introducer!.onChange({ target: { value: selected } });
    render();
    await castForm.submit!({ preventDefault() {} });
    expect(saveCast).toHaveBeenCalledTimes(1);
    expect(saveCast).toHaveBeenCalledWith(expect.objectContaining({
      id: member.id, status: "departed", note: member.note, updatedAt: member.updatedAt,
    }), user, month);
    const saved = vi.mocked(saveCast).mock.calls[0][0];
    expect(saved).toHaveProperty("introducerId", selected || undefined);
    expect(saved).not.toHaveProperty("hourlyRates");
  });

  it("体入の通常編集では共有中の紹介者を表示し、体入の紹介者を別に保存しない", async () => {
    render();
    castForm.buttons.get("編集")!();
    const form = render();
    expect(form).toContain(`<output>${first.name}</output>`);
    expect(castForm.introducer).toBeUndefined();
    await castForm.submit!({ preventDefault() {} });
    expect(saveCast).toHaveBeenCalledTimes(1);
    expect(saveCast).toHaveBeenCalledWith(expect.objectContaining({ id: trial.id, trialHourlyRate: 3000 }), user, month);
    expect(vi.mocked(saveCast).mock.calls[0][0]).not.toHaveProperty("introducerId");
  });

  it("翌月に入店した体入記録は体入月の紹介者を独立して編集できる", () => {
    const laterMember = { ...member, hiredAt: "2026-11-02", departedAt: "2026-11-12" };
    const listing = render(laterMember);
    expect(listing).toContain(old.name);
    expect(castForm.buttons.has("紹介者変更")).toBe(false);
    castForm.buttons.get("編集")!();
    render(laterMember);
    expect(castForm.introducer?.value).toBe(old.id);
  });
});

describe("分割入店顧問料の登録と編集", () => {
  const month = "2026-12";
  const intro: IntroducerRecord = {
    id: "intro-a", name: "紹介者A", feeType: "none", attendanceAdvisoryEnabled: true, entryAdvisoryEnabled: true,
    note: "", createdAt: "", updatedAt: "",
  };
  const other = { ...intro, id: "intro-b", name: "紹介者B" };
  const initial = {
    status: "active", name: "花子", legalName: "山田花子", hourlyRates: { [month]: 3000 }, hiredAt: "2026-12-31",
    introducerId: intro.id, attendanceAdvisoryFee: 1000, entryAdvisoryFee: 0, note: "",
  } as const;
  const order = [month, "2027-01", "2027-02"];
  const cast: CastRecord = {
    ...initial, id: "cast", createdAt: "a", updatedAt: "b",
    monthlyIntroducers: { [month]: { ...intro, attendanceAdvisoryFee: 1000, entryAdvisoryFee: 0 } },
    entryInstallments: {
      order, total: 100000,
      months: Object.fromEntries(order.map((key, i) => [key, {
        introducerId: intro.id, introducerName: intro.name, feeType: intro.feeType, amount: [30000, 0, 70000][i],
      }])),
    },
  };
  const draft = { mode: "split", total: "100000", amounts: ["30000", "0", "70000"] };
  const render = (updates: Partial<AccountingWorkspaceData> = {}, section: "casts" | "introducers" = "casts") => {
    castForm.buttons.clear(); castForm.submit = undefined; castForm.introducer = undefined;
    return renderToStaticMarkup(createElement(CommonForms, {
      section, data: { ...data, casts: [cast], introducers: [intro, other], ...updates }, user, busy: false,
      run: async (action) => { await action(); return true; },
    }));
  };
  beforeEach(() => {
    drafts.set("common.casts.month", month);
    drafts.set("common.casts.rate", 3000);
  });

  it("紹介料発生なしを選んでも顧問料は設定できる", () => {
    drafts.set("common.introducers.editing", intro);
    const html = render({}, "introducers");
    expect(html).toContain('value="none" selected="">紹介料発生なし');
    expect(html).toContain("選択した顧問料だけを計上します。");
    expect(html).toContain("入店顧問料あり");
  });

  it("新規入店は紹介者と月別金額だけを送り、一括分を重複登録しない", async () => {
    drafts.set("common.casts.editing", initial);
    drafts.set("common.casts.entryDraft", { ...draft, amounts: ["30000", "", "70000"] });
    expect(render()).toContain("発生しない月は0円を入力");
    await castForm.submit!({ preventDefault() {} });
    expect(saveCast).not.toHaveBeenCalled();
    drafts.set("common.casts.entryDraft", draft);
    expect(render()).toContain("2027年2月度");
    await castForm.submit!({ preventDefault() {} });
    const value = vi.mocked(saveCast).mock.calls[0][0];
    expect(value).toMatchObject({ introducerId: intro.id, attendanceAdvisoryFee: 1000,
      entryPlanEdit: { mode: "split", total: 100000, amounts: [30000, 0, 70000] } });
    expect(value).not.toHaveProperty("entryAdvisoryFee");
    expect(value).not.toHaveProperty("entryInstallments");
  });

  it("入店翌月の配分変更で月度紹介者や顧問料の条件を上書きしない", async () => {
    drafts.set("common.casts.month", "2027-01");
    render();
    castForm.buttons.get("編集")!();
    drafts.set("common.casts.entryDraft", { ...draft, amounts: ["30000", "1", "69999"] });
    const html = render({ monthStates: [{ month, status: "closed", revision: 1, updatedAt: "", updatedBy: "" }] });
    expect(html).toContain("確定済み");
    await castForm.submit!({ preventDefault() {} });
    const value = vi.mocked(saveCast).mock.calls[0][0];
    expect(value.entryPlanEdit).toEqual({ mode: "split", total: 100000, amounts: [30000, 1, 69999] });
    for (const key of ["introducerId", "attendanceAdvisoryFee", "entryAdvisoryFee", "entryInstallments"]) {
      expect(value).not.toHaveProperty(key);
    }
  });

  it("体入からの入店も採用月を起点に分割を登録する", async () => {
    const trial: CastRecord = {
      name: "花子", legalName: "山田花子", status: "trial", hourlyRates: {}, trialHourlyRate: 2500,
      trialDate: "2026-11-30", id: "trial", note: "", createdAt: "", updatedAt: "",
    };
    drafts.set("common.casts.sourceTrialId", trial.id);
    drafts.set("common.casts.editing", { ...trial, ...initial });
    drafts.set("common.casts.month", "2026-11");
    drafts.set("common.casts.entryDraft", draft);
    expect(render({ casts: [trial] })).toContain("2026年12月度");
    await castForm.submit!({ preventDefault() {} });
    expect(saveCast).not.toHaveBeenCalled();
    expect(convertTrialCast).toHaveBeenCalledExactlyOnceWith(trial.id, expect.objectContaining({
      hiredAt: initial.hiredAt, introducerId: intro.id, hourlyRates: { [month]: 3000 },
      entryPlanEdit: { mode: "split", total: 100000, amounts: [30000, 0, 70000] },
    }), user, month);
  });

  it("全月の確定解除後は採用月で一括に戻せる", async () => {
    drafts.set("common.casts.editing", { ...cast, entryAdvisoryFee: 75000 });
    drafts.set("common.casts.entryDraft", { ...draft, mode: "single" });
    drafts.set("common.casts.introducerDirty", true);
    const monthStates = order.map(key => ({ month: key, status: "open" as const, revision: 2, currentSnapshotRevision: 1, updatedAt: "", updatedBy: "" }));
    expect(render({ monthStates })).toContain('value="75000"');
    await castForm.submit!({ preventDefault() {} });
    expect(vi.mocked(saveCast).mock.calls[0][0]).toMatchObject({
      introducerId: intro.id, entryAdvisoryFee: 75000, entryPlanEdit: { mode: "single" },
    });
    const single = {
      ...cast, entryInstallments: undefined, entryAdvisoryFee: 75000,
      monthlyIntroducers: { [month]: { ...intro, entryAdvisoryFee: 75000, attendanceAdvisoryFee: 1000 } },
    };
    const options = { casts: [single], monthStates };
    render(options);
    castForm.buttons.get("編集")!();
    expect(render(options)).toContain('value="75000"');
    expect(drafts.get("common.casts.entryDraft")).toBeNull();
    drafts.set("common.casts.entryDraft", { mode: "split", total: "75000", amounts: ["50000", "25000"] });
    render(options);
    await castForm.submit!({ preventDefault() {} });
    const submitted = vi.mocked(saveCast).mock.calls[1][0];
    expect(submitted).toMatchObject({
      introducerId: intro.id, entryPlanEdit: { mode: "split", total: 75000, amounts: [50000, 25000] },
    });
    expect(submitted).not.toHaveProperty("entryAdvisoryFee");
  });

  it("変更前の支払先を継続後に採用月から再配分しても、各月の支払先と新しい紹介者を維持する", async () => {
    drafts.set("common.casts.month", "2027-01");
    render();
    castForm.buttons.get("編集")!();
    render();
    castForm.introducer!.onChange({ target: { value: other.id } });
    drafts.set("common.casts.entryDraft", { ...draft, action: "keep" });
    render();
    await castForm.submit!({ preventDefault() {} });
    const first = vi.mocked(saveCast).mock.calls[0][0];
    expect(first.entryPlanEdit).toEqual({ mode: "split", action: "keep" });
    const changed: CastRecord = {
      ...cast, monthlyIntroducers: {
        ...cast.monthlyIntroducers, "2027-01": { ...other, attendanceAdvisoryFee: 1000, entryAdvisoryFee: 0 },
      },
      entryInstallments: resolveEntryPlan({
        before: cast, hiredMonth: month, selectedMonth: "2027-01", introducer: other,
        changingIntroducer: true, edit: first.entryPlanEdit, states: {},
      }),
    };
    const options = { casts: [changed] };
    render(options);
    castForm.buttons.get("編集")!();
    const html = render(options);
    expect(castForm.introducer?.value).toBe(other.id);
    expect(html).toContain("2027年1月度<small>　紹介者A</small>");
    drafts.set("common.casts.editing", null);
    drafts.set("common.casts.month", month);
    render(options);
    castForm.buttons.get("編集")!();
    drafts.set("common.casts.entryDraft", { ...draft, amounts: ["40000", "10000", "50000"] });
    render(options);
    expect(castForm.introducer?.value).toBe(intro.id);
    await castForm.submit!({ preventDefault() {} });
    const second = vi.mocked(saveCast).mock.calls[1][0];
    expect(second).not.toHaveProperty("introducerId");
    expect(second.monthlyIntroducers).toEqual(changed.monthlyIntroducers);
    const updated = resolveEntryPlan({
      before: changed, hiredMonth: month, selectedMonth: month, introducer: intro,
      changingIntroducer: false, edit: second.entryPlanEdit, states: {},
    });
    expect(order.map(key => updated?.months[key].introducerId)).toEqual([intro.id, intro.id, intro.id]);
    expect(order.map(key => updated?.months[key].amount)).toEqual([40000, 10000, 50000]);
  });

  it.each(["2027-01", "2027-02", "2027-03"])("歩合のみ変更した紹介者の削除警告に月度設定（%s）が含まれ、元の分割額は含まれない", (key) => {
    const confirm = vi.fn(() => false);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-31T15:01:00Z")); // 日本時間2月1日
    vi.stubGlobal("window", { confirm });
    try {
      render({
        introducers: [intro, other], casts: [{ ...cast, monthlyIntroducers: { ...cast.monthlyIntroducers,
          [key]: { ...other, attendanceAdvisoryFee: 500, entryAdvisoryFee: 0 },
        } }],
      }, "introducers");
      castForm.buttons.get("削除")!();
    } finally { vi.unstubAllGlobals(); vi.useRealTimers(); }
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("紹介者B"));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("花子（在籍）"));
    expect(confirm).not.toHaveBeenCalledWith(expect.stringContaining("取消合計"));
  });

  it("紹介者削除時は歩合を別の紹介者へ移した後の分割も警告し、確定済み月を除く", () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("window", { confirm });
    try {
      render({
        introducers: [other, intro], casts: [{ ...cast, introducerId: other.id }],
        monthStates: [{ month, status: "closed", revision: 1, updatedAt: "", updatedBy: "" }],
      }, "introducers");
      castForm.buttons.get("削除")!();
    } finally { vi.unstubAllGlobals(); }
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("花子（在籍）"));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("2027年1月度　紹介者A　￥0"));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("取消合計 ￥70,000"));
  });

  it("残額の扱いを選ぶまで紹介者の変更を保存できない", async () => {
    drafts.set("common.casts.month", "2027-01");
    render();
    castForm.buttons.get("編集")!();
    render();
    castForm.introducer!.onChange({ target: { value: other.id } });
    expect(render()).toContain("紹介者Bへ引き継ぐ");
    await castForm.submit!({ preventDefault() {} });
    expect(saveCast).not.toHaveBeenCalled();
    drafts.set("common.casts.entryDraft", { ...draft, action: "transfer" });
    render();
    await castForm.submit!({ preventDefault() {} });
    expect(vi.mocked(saveCast).mock.calls[0][0]).toMatchObject({
      introducerId: other.id, entryPlanEdit: { mode: "split", action: "transfer" },
    });
  });

  it("分割中は採用月の移動だけを止め、同月内の変更は受け付ける", async () => {
    drafts.set("common.casts.editing", { ...cast, hiredAt: "2026-11-30" });
    expect(render()).toContain("採用月を変更できません");
    await castForm.submit!({ preventDefault() {} });
    expect(saveCast).not.toHaveBeenCalled();
    drafts.set("common.casts.editing", { ...cast, hiredAt: "2026-12-10" });
    render();
    await castForm.submit!({ preventDefault() {} });
    expect(vi.mocked(saveCast).mock.calls[0][0].hiredAt).toEqual("2026-12-10");
  });
});

describe("キャストの入店取消", () => {
  const hireMonth = "2026-11";
  const trialMonth = "2026-10";
  const trial: CastRecord = {
    id: "trial-cast", status: "trial", name: "花子", legalName: "山田花子", trialDate: `${trialMonth}-23`, convertedToCastId: "active-cast",
    hourlyRates: {}, trialHourlyRate: 3000, note: "", createdAt: `${trialMonth}-23`, updatedAt: `${hireMonth}-01`,
  };
  const active: CastRecord = {
    id: "active-cast", status: "active", name: trial.name, legalName: trial.legalName, hiredAt: `${hireMonth}-01`, convertedFromTrialId: trial.id,
    hourlyRates: { [hireMonth]: 4000 }, note: "", createdAt: `${hireMonth}-01`, updatedAt: `${hireMonth}-02`,
  };
  const work = (cast: CastRecord, kind: DailyCast["kind"], status: DailyClosing["status"], businessDate: string) => ({
    id: businessDate, businessDate, status,
    casts: [{ masterId: cast.id, posCastId: `pos-${cast.id}`, name: cast.name, kind, hours: 4 } as DailyCast],
  } as DailyClosing);
  const render = (updates: Partial<AccountingWorkspaceData> = {}) => {
    castForm.buttons.clear();
    return renderToStaticMarkup(createElement(CommonForms, {
      section: "casts", data: { ...data, casts: [trial, active], ...updates }, user, busy: false,
      run: async (action) => { await action(); return true; },
    }));
  };
  beforeEach(() => { drafts.set("common.casts.month", hireMonth); });

  it("承認済み体入と承認前在籍だけなら取消でき、再照合を案内して体入月へ戻る", async () => {
    const markup = render({ closings: [
      work(trial, "trial", "approved", `${trialMonth}-23`),
      work(active, "regular", "submitted", `${hireMonth}-01`),
    ] });
    expect(markup).toContain('class="button danger mini">入店取消</button>');
    const confirm = vi.fn(() => true);
    vi.stubGlobal("window", { confirm });
    try { await castForm.buttons.get("入店取消")!(); } finally { vi.unstubAllGlobals(); }
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(`${trialMonth}月度の体入キャストに戻しますか？`));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("再送・承認の前にキャスト照合を修正してください。"));
    expect(cancelCastConversion).toHaveBeenCalledExactlyOnceWith(active.id, active.updatedAt, user);
    expect(drafts.get("common.casts.month")).toBe(trialMonth);
    expect(drafts.get("common.casts.tab")).toBe("trial");
  });

  it("表示月以外の承認済み在籍勤務でも取消を無効にする", () => {
    const markup = render({ closings: [work(active, "regular", "approved", "2026-12-01")] });
    expect(markup).toContain('disabled="">入店取消</button>');
    expect(markup).toContain("承認済みの在籍勤務があるため入店取消できません。");
  });

  it("採用月の確定済みは確定解除を案内し、元体入のない直接入店には操作を表示しない", () => {
    const markup = render({ monthStates: [{ month: hireMonth, status: "closed", revision: 1, updatedAt: "", updatedBy: user.uid }] });
    expect(markup).toContain('disabled="">入店取消</button>');
    expect(markup).toContain(`入店取消するには${hireMonth}月度の月次確定を解除してください。`);
    expect(render({ casts: [{ ...active, convertedFromTrialId: undefined }] })).not.toContain(">入店取消</button>");
  });

  it("取消済み在籍の逆参照を無視して、元体入を再入店できるようにする", () => {
    drafts.set("common.casts.month", trialMonth);
    drafts.set("common.casts.tab", "trial");
    const markup = render({ casts: [{ ...trial, convertedToCastId: undefined }], archivedCasts: [{
      ...active, entryCancelledAt: `${hireMonth}-02`, deletedAt: `${hireMonth}-02`,
    }] });
    expect(markup).toContain(">入店</button>");
    expect(markup).not.toContain("入店済み");
  });
});
