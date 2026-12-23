import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { User } from "firebase/auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DailyClosing, PosClosingV3 } from "@/domain/gms";
import type { AccountingWorkspaceData } from "@/domain/month-accounting";
import type { ShopDay } from "@/domain/shop-data";
import { shopOperation } from "@/lib/shop/operations";
import { ShopSubmissionUnconfirmed } from "@/lib/shop-client";
import { shopWorkspace } from "@/lib/shop/projection";
import { DailyPreview, StoreWork } from "./store-work";

const ui = vi.hoisted(() => ({
  draft: {} as Record<string, unknown>, state: [] as unknown[], index: 0,
  effects: [] as Array<() => unknown>,
  deps: [] as Array<readonly unknown[] | undefined>, effectIndex: 0,
  buttons: new Map<string, () => unknown>(),
  check: undefined as undefined | ((value: unknown) => void),
  file: undefined as undefined | ((value: unknown) => Promise<void>),
  request: vi.fn(), direct: vi.fn(), load: vi.fn(), parse: vi.fn(),
}));
vi.mock("@/lib/shop-client", async (original) => ({
  ...await original<typeof import("@/lib/shop-client")>(), shopRequest: ui.request,
}));
vi.mock("@/lib/firebase/repository", () => ({
  loadWorkspaceData: ui.load, submitClosing: ui.direct, withdrawClosing: ui.direct, deleteUnapprovedClosing: ui.direct,
}));
vi.mock("@/domain/gms", async (original) => ({
  ...await original<typeof import("@/domain/gms")>(), parsePosClosingV3: ui.parse,
}));
vi.mock("./trial-registration", () => ({ TrialRegistration: ({ shop }: { shop: boolean }) => shop ? "店舗体入" : "通常体入" }));

// 実際のイベントと下書き復元をサーバー描画の間で再現する。Firebaseには接続しない。
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState<T>(initial: T | (() => T)) {
    const id = ui.index++;
    if (!(id in ui.state)) ui.state[id] = typeof initial === "function" ? (initial as () => T)() : initial;
    return [ui.state[id], (value: T) => { ui.state[id] = value; }];
  },
  useEffect(effect: () => unknown, deps?: readonly unknown[]) {
    const index = ui.effectIndex++;
    const previous = ui.deps[index];
    if (!previous || !deps || deps.some((value, i) => previous[i] !== value)) ui.effects.push(effect);
    ui.deps[index] = deps;
  },
}));
vi.mock("./update-drafts", () => ({
  useRecoverableState<T>(key: string, initial: T | (() => T)) {
    if (!Object.hasOwn(ui.draft, key)) ui.draft[key] = typeof initial === "function" ? (initial as () => T)() : initial;
    return [ui.draft[key], (next: T | ((value: T) => T)) => {
      ui.draft[key] = typeof next === "function" ? (next as (value: T) => T)(ui.draft[key] as T) : next;
    }];
  },
  useUpdateDraftBusy() {},
}));
vi.mock("./ui", async (original) => {
  const components = await original<typeof import("./ui")>();
  const react = await import("react");
  type Props = { children?: import("react").ReactNode; disabled?: boolean; type?: string; onClick?: () => unknown; onChange?: (event: unknown) => Promise<void> };
  function collect(node: import("react").ReactNode) {
    if (Array.isArray(node)) return node.forEach(collect);
    if (!react.isValidElement<Props>(node) || node.props.disabled) return;
    const { children, type, onClick, onChange } = node.props;
    if (node.type === "button" && onClick && typeof children === "string" && !ui.buttons.has(children)) ui.buttons.set(children, onClick);
    if (node.type === "input" && type === "file") ui.file = onChange;
    if (node.type === "input" && type === "checkbox") ui.check = onChange;
    collect(children);
  }
  return { ...components, Card(props: Parameters<typeof components.Card>[0]) {
    collect(props.children);
    return react.createElement(components.Card, props);
  } };
});

const date = "2026-09-16";
const pos: PosClosingV3 = {
  businessDate: date, schema: "club-genesis-pos-closing", schemaVersion: 3, status: "closed",
  sales: { cashSales: 60000, cardSales: 0, totalSales: 60000 }, customers: { groupCount: 0, totalCustomers: 0 },
  nominations: { honShimeiCount: 0, jonaiCount: 0 }, transactions: [], castSales: [], castWork: [],
  enteredCasts: [], exitedCasts: [], trialCasts: [], rosterSnapshot: { complete: true, capturedAt: "", casts: [] },
  lifecycleEvents: [], submissionId: "submitted", generatedAt: "", checksum: "a".repeat(64),
  checksumAlgorithm: "sha256", checksumCanonicalization: "recursive-key-sort-v1",
};
const context = { previousClosingId: "daily_20260915", previousBusinessDate: "2026-09-15", previousClosingCash: 190000,
  openingShortfall: 10000, openingPersonalDebt: 0 };
const returned: DailyClosing = {
  id: "daily_20260916", status: "returned", businessDate: date, updatedAt: "2026-09-17T00:00:00.000Z", returnReason: "勤務を訂正",
  posSnapshot: pos, sales: pos.sales, customers: pos.customers, nominations: pos.nominations, submissionId: pos.submissionId, checksum: pos.checksum,
  casts: [], staffWork: [{ staffId: "s", name: "非公開時給の人", kind: "regular", hourlyRate: 3210, hours: 6, startTime: "20:00", endTime: "02:00", dailyPayment: 0 }],
  drivers: [{ driverId: "d", name: "運転担当", dailyRate: 9876, dailyPayment: 0 }],
  expenses: [], staffDailyPaymentTotal: 0, dispatchStaffPayment: 0, dispatchCastPayment: 0, dispatchFee: 0, liquorDeliveryAmount: 0,
  cash: { ...pos.sales, cashFloat: 200000, expenseAndPaymentTotal: 0, expectedClosingCash: 260000, cashProfit: 60000,
    actualClosingCash: 260000, difference: 0, funding: { ...context, schema: 2, confirmed: true, companyReplenishment: 10000,
      personalReplenishment: 0, companyTransfer: 0, personalRepayment: 0, closingPersonalDebt: 0 } },
};
const workspace: AccountingWorkspaceData = {
  casts: [], staff: [], drivers: [], introducers: [], liquor: [], closings: [returned], adjustments: [],
  archivedCasts: [], archivedStaff: [], introducerEntryEvents: [], introducerDeletionCommits: [],
  introducerMonthEvents: [], monthStates: [], monthSnapshots: [], cashFloat: 200000,
};
const day: ShopDay = { data: workspace, cashContext: context, duplicate: false };
const selected = { id: returned.id, updatedAt: returned.updatedAt, businessDate: date };
const file = (value: PosClosingV3) => ({ currentTarget: { files: [{ text: async () => JSON.stringify(value) }], value: "pos.json" } });

async function render(data = workspace, refreshed = true, errors?: unknown[]) {
  ui.index = 0; ui.effectIndex = 0; ui.buttons.clear(); ui.file = ui.check = undefined;
  const markup = renderToStaticMarkup(createElement(StoreWork, { data, shop: true, user: { uid: "shop" } as User, busy: false,
    run: async (action) => {
      try { await action(); return refreshed; }
      catch (error) { if (!errors) throw error; errors.push(error); return false; }
    } }));
  for (const effect of ui.effects.splice(0)) effect();
  await new Promise((resolve) => setTimeout(resolve, 0));
  return markup;
}

beforeEach(() => {
  ui.draft = {}; ui.state = []; ui.deps = []; ui.direct.mockClear();
  ui.load.mockReset();
  ui.parse.mockReset().mockImplementation(async (value: unknown) => value);
  ui.request.mockReset().mockResolvedValue(day);
});

describe("店舗専用の営業日作成", () => {
  it("POS形式の署名付きJSONから送信操作まで、同伴・延長・2人均等ボトル・体入の金額を保持してサーバーに渡す", async () => {
    const { parsePosClosingV3, sha256Checksum } = await vi.importActual<typeof import("@/domain/gms")>("@/domain/gms");
    ui.parse.mockImplementation(parsePosClosingV3);
    const base = { createdAt: "", updatedAt: "", note: "", legalName: "" };
    const full: AccountingWorkspaceData = { ...workspace, closings: [],
      casts: [{ ...base, id: "c1", name: "花", status: "active", hiredAt: "2026-09-01", hourlyRates: { "2026-09": 5000 } },
        { ...base, id: "c2", name: "春", status: "trial", trialDate: date, trialHourlyRate: 2500, hourlyRates: {} }],
      liquor: [{ ...base, id: "wine", kind: "champagneWine", name: "シャンパン", salePrice: 35000, costPrice: 12500 }],
    };
    const data = shopWorkspace(full, "2026-09").store;
    const service = { uid: "service" } as User;
    ui.load.mockResolvedValue(full);
    ui.request.mockImplementation((action, payload) => shopOperation({ service, uid: "shop" }, action, JSON.parse(JSON.stringify(payload))));
    const item = { quantity: 1, backTargetCastIds: [], backTargetCastNames: [], banaiExtCastIds: [], isSet: false,
      isHonShimei: false, isBanaiShimei: false, isExtension: false, isBanaiExtension: false, isDiscount: false };
    const target = { backTargetCastIds: ["p1"], backTargetCastNames: ["花"], backAllocation: "single" };
    const shift = { startTime: "20:00", endTime: "00:07", breakMinutes: 0, hours: 4 };
    const source: PosClosingV3 = {
      ...pos, generatedAt: "2026-09-17T03:00:00+09:00",
      rosterSnapshot: { ...pos.rosterSnapshot, capturedAt: "2026-09-16T19:00:00+09:00" },
      sales: { cashSales: 60000, cardSales: 40000, totalSales: 100000 },
      customers: { groupCount: 1, totalCustomers: 1 }, nominations: { honShimeiCount: 2, jonaiCount: 0 },
      transactions: [{
        transactionId: "tx-1", tableId: "1", tableLabel: "A", startTime: Date.parse("2026-09-16T20:30:00+09:00"),
        endTime: Date.parse("2026-09-17T00:00:00+09:00"), payMethod: "split",
        splits: [{ method: "cash", amount: 60000 }, { method: "card", amount: 40000 }],
        subtotal: 100000, discount: 0, tax: 0, total: 100000, items: [
          { ...item, itemId: "a", label: "セット", category: "set", price: 49000, isSet: true },
          { ...item, itemId: "b", label: "本指名", category: "honShimei", price: 2000, isHonShimei: true, castId: "p1", castName: "花" },
          { ...item, itemId: "c", label: "本指名", category: "honShimei", price: 2000, isHonShimei: true, castId: "p2", castName: "春" },
          { ...item, ...target, itemId: "d", label: "同伴", category: "dohan", price: 3000 },
          { ...item, itemId: "e", label: "延長", category: "extension", price: 7000, isExtension: true },
          { ...item, itemId: "f", label: "シャンパン", category: "champagneWine", price: 35000,
            backTargetCastIds: ["p1", "p2"], backTargetCastNames: ["花", "春"], backAllocation: "equal" },
          { ...item, ...target, itemId: "g", label: "ドリンク", category: "castDrink", price: 2000 },
        ],
      }],
      castWork: [{ ...shift, castId: "p1", castName: "花", castType: "regular", isTrial: false },
        { ...shift, castId: "p2", castName: "春", castType: "trial", isTrial: true }],
      castSales: [{ castId: "p1", castName: "花", honShimeiSales: 50000, jonaiExtensionSales: 0, drinkSales: 2000, totalAttributedSales: 50000 },
        { castId: "p2", castName: "春", honShimeiSales: 50000, jonaiExtensionSales: 0, drinkSales: 0, totalAttributedSales: 50000 }],
    };
    source.checksum = await sha256Checksum({ ...source });
    await render(data);
    await ui.file!(file(source));
    expect(await render(data)).toContain("照合済み");
    ui.buttons.get("照合を確定して店舗データ作成へ")!();
    await render(data);
    ui.buttons.get("店舗データを確認して現金照合へ")!();
    ui.draft["store.shop.workflow.new.openingPersonalDebt"] = 0;
    ui.draft["store.shop.workflow.new.personalRepayment"] = 0;
    await render(data);
    ui.check!({ target: { checked: true } });
    await render(data);
    ui.buttons.get("現金照合内容を確認して送信確認へ")!();
    expect(await render(data)).toContain("シャンパン");
    ui.buttons.get("確認済み・経理へ送信")!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ui.request).toHaveBeenCalledTimes(2);
    expect(ui.direct).toHaveBeenCalledWith(expect.objectContaining({
      id: "daily_20260916", checksum: source.checksum, shopSubmissionReceipt: expect.stringMatching(/^[a-f0-9-]{36}$/),
      casts: [
        expect.objectContaining({ masterId: "c1", hourlyRate: 5000, honShimeiCount: 1, dohanCount: 1, dohanBack: 5000,
          liquorCost: 6250, bottles: [expect.objectContaining({ backAmount: 2810 })], drinkSales: 2000 }),
        expect.objectContaining({ masterId: "c2", hourlyRate: 2500, dailyPayment: 10000, dohanCount: 0, liquorCost: 6250 }),
      ],
      cash: expect.objectContaining({ cashProfit: 50000, expectedClosingCash: 250000 }),
    }), service, undefined, "shop");
  });

  it("複数状態が混在しても差戻し日と理由だけを表示し、役割変更前の復元値を使わない", async () => {
    const hidden = (["approved", "withdrawn", "submitted"] as const).map((status, i) => ({
      ...returned, status, businessDate: "2026-09-0" + (i + 1), id: status, returnReason: "非表示の理由",
    }));
    ui.draft["store.editing"] = hidden[0];
    ui.draft["store.workflow.new.pos"] = pos;
    const markup = await render({ ...workspace, closings: [...hidden, returned] });
    expect(markup).toContain(date);
    expect(markup).toContain("勤務を訂正");
    for (const text of ["非表示の理由", "非公開時給の人", "現金管理の未入力", "送信済みデータ", "完全削除", "取下げ", "プレビュー", "store-sent-data", "260,000"]) {
      expect(markup).not.toContain(text);
    }
    expect(ui.request).not.toHaveBeenCalled();
    ui.buttons.get("再編集")!();
    expect(ui.draft["store.shop.editing"]).toEqual(selected);
  });

  it.each(["approved", "withdrawn", "submitted", "returned"] as const)("差戻し後の状態・版が変われば古い編集画面は復元しない（%s）", async (status) => {
    ui.draft["store.shop.editing"] = selected;
    const markup = await render({ ...workspace, closings: [{ ...returned, status, updatedAt: status === "returned" ? "new" : selected.updatedAt }] });
    expect(markup).toContain("差戻しの状態が変わりました");
    expect(markup).not.toContain("非公開時給の人");
    expect(ui.request).not.toHaveBeenCalled();
  });

  it("再編集の日次照合が完了するまで明細を隠し、在籍者の給与単価を送信確認にも表示しない", async () => {
    ui.draft["store.shop.editing"] = selected;
    expect(await render()).not.toContain("非公開時給の人");
    expect(ui.request).toHaveBeenCalledWith("day", { businessDate: date, closingId: selected.id, expectedUpdatedAt: selected.updatedAt, references: [], items: [] });
    const details = await render();
    expect(details).toContain("店舗体入");
    const closing = { ...returned, staffWork: [...returned.staffWork, { ...returned.staffWork[0], kind: "trial" as const, staffId: "trial", hourlyRate: 2099 }] };
    const preview = renderToStaticMarkup(createElement(DailyPreview, { closing, shop: true }));
    for (const markup of [details, preview]) {
      expect(markup).toContain("運転担当");
      expect(markup).toContain("非公開時給の人");
      expect(markup).not.toMatch(/日給|9,876|3,210|登録時時給/);
    }
    expect(preview).toContain("2,099");
    const full = renderToStaticMarkup(createElement(DailyPreview, { closing }));
    expect(full).toContain("3,210");
    expect(full).toContain("9,876");
  });

  it("新規取込で登録済みの日は過去明細を開かず止める", async () => {
    ui.request.mockResolvedValueOnce({ ...day, duplicate: true });
    const blank = { ...workspace, closings: [] };
    await render(blank);
    await ui.file!(file(pos));
    expect(ui.request).toHaveBeenCalledWith("day", { businessDate: date, references: [], items: [] });
    const markup = await render(blank);
    expect(markup).toContain("登録済み");
    expect(markup).not.toContain("store-sent-data");
    expect(ui.draft["store.shop.workflow.new.pos"]).toBeNull();
  });

  it("照合要求にはボトル2区分の名前・金額だけを含め、会計明細やドリンクを渡さない", async () => {
    const transaction = {
      transactionId: "控え", tableId: "table", tableLabel: "A", startTime: 0, endTime: 1, payMethod: "cash",
      splits: [], subtotal: 60000, total: 60000, tax: 0, discount: 0,
      items: ["champagneWine", "castDrink", "keepBottle"].map((category, i) => ({
        category, itemId: String(i), label: "商品" + i, quantity: 1, price: 20000, backTargetCastIds: [],
        backTargetCastNames: [], banaiExtCastIds: [], isSet: false, isHonShimei: false, isBanaiShimei: false,
        isExtension: false, isBanaiExtension: false, isDiscount: false,
      })),
    };
    await render({ ...workspace, closings: [] });
    await ui.file!(file({ ...pos, transactions: [transaction] }));
    expect(ui.request).toHaveBeenCalledWith("day", { businessDate: date, references: [], items: [
      { kind: "champagneWine", name: "商品0", salePrice: 20000 },
      { kind: "keepBottle", name: "商品2", salePrice: 20000 },
    ] });
  });

  it("体入の登録後に照合先の取得が失敗しても保留し、再取得後に当日の一致する候補を紐付ける", async () => {
    const blank = { ...workspace, closings: [] };
    const registered = { id: "c1", name: "さくら", legalName: "", status: "trial", trialDate: date,
      trialHourlyRate: 2700, hourlyRates: {}, note: "", createdAt: "", updatedAt: "" };
    ui.draft["store.shop.workflow.new.pos"] = { ...pos, castWork: [{ castId: "p", castName: "さくら",
      castType: "trial", isTrial: true, startTime: "20:00", endTime: "01:00", hours: 5, breakMinutes: 0 }] };
    const pending = { kind: "cast", sourceId: "p", id: "c1", name: "さくら", rate: 2700, businessDate: date, submissionId: pos.submissionId };
    ui.draft["store.shop.workflow.new.pendingTrial"] = pending;
    ui.request.mockRejectedValueOnce(new Error("再確認が必要です")).mockResolvedValueOnce({ ...day, data: { ...blank, casts: [registered] } });
    expect(await render(blank)).toContain("営業日の情報を確認しています");
    expect(ui.draft["store.shop.workflow.new.trial.staff"]).toBeNull();
    expect(ui.draft["store.shop.workflow.new.trial.cast"]).toBeNull();
    expect(await render(blank)).toContain("再確認が必要です");
    expect(ui.draft["store.shop.workflow.new.pendingTrial"]).toEqual(pending);
    ui.buttons.get("営業日の情報を再取得")!();
    await render(blank);
    await render(blank);
    expect(ui.draft["store.shop.workflow.new.pendingTrial"]).toBeNull();
    expect(ui.draft["store.shop.workflow.new.mapping"]).toEqual({ p: "c1" });
    expect(ui.request).toHaveBeenCalledTimes(2);
  });

  it("営業日照合成功後は選択対象を自動照合し、店舗の登録済み時給が0のときも在籍スタッフを勤務に追加する", async () => {
    const base = { status: "active" as const, hiredAt: "2026-09-01", createdAt: "", updatedAt: "", note: "" };
    const blank = { ...workspace, closings: [] };
    ui.request.mockResolvedValueOnce({ ...day, data: {
      ...blank, staff: [{ ...base, id: "s1", name: "担当者" }], casts: [{ ...base, id: "c1", name: "さくら", legalName: "", hourlyRates: {} }],
    } });
    const imported = { ...pos, castWork: [{ castId: "p", castName: "さくら", castType: "regular" as const, isTrial: false, startTime: "20:00", endTime: "01:00", hours: 5, breakMinutes: 0 }] };
    await render(blank);
    await ui.file!(file(imported));
    expect(ui.request).toHaveBeenCalledWith("day", { businessDate: date, references: [{ name: "さくら", kind: "regular" }], items: [] });
    expect(await render(blank)).toContain("照合済み");
    expect(ui.draft["store.shop.workflow.new.mapping"]).toEqual({ p: "c1" });
    ui.buttons.get("照合を確定して店舗データ作成へ")!();
    ui.draft["store.shop.workflow.new.staffId"] = "s1";
    await render(blank);
    ui.buttons.get("追加")!();
    expect(ui.draft["store.shop.workflow.new.staffWork"]).toMatchObject([{ staffId: "s1", hours: 6, hourlyRate: 0 }]);
  });

  it("前日現金がつり銭を超える範囲で変わっても、金額は開示せず、改訂理由を要求する", async () => {
    const context = { ...day.cashContext, previousClosingCash: 200000, openingShortfall: 0, openingPersonalDebt: 0 };
    const record = { ...returned, cash: { ...returned.cash, funding: { ...returned.cash.funding!, ...context, companyReplenishment: 0 } } };
    const data = { ...workspace, closings: [record] };
    ui.request.mockResolvedValueOnce({ ...day, data, cashContext: context, previousCashChanged: true });
    ui.draft["store.shop.editing"] = selected;
    await render(data); await render(data);
    ui.buttons.get("店舗データを確認して現金照合へ")!();
    const markup = await render(data);
    expect(markup).toContain("前営業日の現金残額が変更されています");
    expect(markup).toContain("現金記録の追加・変更理由");
    expect(markup).not.toContain("前営業日の現金残額</td>");
    expect(ui.buttons.has("現金照合内容を確認して送信確認へ")).toBe(false);
  });

  it.each([0, 10000])("前営業日の記録がなければ確認済みの未返済額%s円を誤って変更扱いしない", async (debt) => {
    const context = { previousClosingId: "", previousBusinessDate: "", previousClosingCash: 200000,
      openingShortfall: 0, openingPersonalDebt: null };
    const funding = { ...returned.cash.funding!, ...context, companyReplenishment: 0, openingPersonalDebt: debt, closingPersonalDebt: debt };
    const data = { ...workspace, closings: [{ ...returned, cash: { ...returned.cash, funding } }] };
    ui.request.mockResolvedValueOnce({ ...day, data, cashContext: context });
    ui.draft["store.shop.editing"] = selected;
    await render(data); await render(data);
    ui.buttons.get("店舗データを確認して現金照合へ")!();
    const markup = await render(data);
    expect(markup).not.toMatch(/前営業日の前提が保存時から変わっています|現金記録の追加・変更理由/);
    expect(ui.buttons.has("現金照合内容を確認して送信確認へ")).toBe(false);
    ui.check!({ target: { checked: true } });
    await render(data);
    expect(ui.buttons.has("現金照合内容を確認して送信確認へ")).toBe(true);
  });

  it.each([true, false])("再送の成功応答が届かなくても、同じ操作の確認に成功したときだけ下書きを閉じる（自動確認成功=%s）", async (confirmed) => {
    ui.draft["store.shop.editing"] = selected;
    await render(); await render();
    ui.buttons.get("店舗データを確認して現金照合へ")!();
    await render();
    ui.check!({ target: { checked: true } });
    await render();
    ui.buttons.get("現金照合内容を確認して送信確認へ")!();
    const errors: unknown[] = [];
    await render(workspace, true, errors);
    ui.request.mockRejectedValueOnce(new ShopSubmissionUnconfirmed()).mockResolvedValueOnce(confirmed);
    ui.buttons.get("確認済み・経理へ再送")!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const receipt = ui.request.mock.calls.find(([action]) => action === "submit")![1].receipt;
    const proof = { id: selected.id, expectedUpdatedAt: selected.updatedAt, businessDate: date,
      receipt, submissionId: pos.submissionId, checksum: pos.checksum };
    expect(receipt).toMatch(/^[a-f0-9-]{36}$/);
    expect(ui.request).toHaveBeenLastCalledWith("submitReceipt", proof);
    if (!confirmed) {
      expect(errors[0]).toBeInstanceOf(ShopSubmissionUnconfirmed);
      expect(ui.draft["store.shop.editing"]).toEqual(selected);
      ui.request.mockRejectedValueOnce(new Error("営業日の状態を確認できません。"));
      await render();
      const blocked = await render();
      expect(blocked).not.toContain("非公開時給の人");
      ui.request.mockResolvedValueOnce(true);
      ui.buttons.get("送信結果を再確認")!();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(ui.request).toHaveBeenLastCalledWith("submitReceipt", proof);
    } else expect(errors).toHaveLength(0);
    expect(ui.request.mock.calls.filter(([action]) => action === "submit")).toHaveLength(1);
    expect(ui.draft["store.shop.editing"]).toBeNull();
    expect(await render()).not.toContain("勤務を訂正");
  });

  it.each([true, false])("店舗APIで版付き再送が完了したら送信明細を閉じる（再読込成功=%s）", async (refreshed) => {
    ui.draft["store.shop.editing"] = selected;
    await render(); await render();
    ui.buttons.get("店舗データを確認して現金照合へ")!();
    const markup = await render();
    expect(markup).toContain("10,000");
    expect(markup).not.toContain("190,000");
    ui.check!({ target: { checked: true } });
    await render();
    ui.buttons.get("現金照合内容を確認して送信確認へ")!();
    await render(workspace, refreshed);
    ui.buttons.get("確認済み・経理へ再送")!();
    expect(ui.request).toHaveBeenLastCalledWith("submit", expect.objectContaining({
      expectedUpdatedAt: selected.updatedAt,
      value: expect.objectContaining({ id: selected.id, cash: returned.cash }),
    }));
    expect(ui.direct).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ui.draft["store.shop.editing"]).toBeNull();
    const afterSubmit = await render();
    expect(afterSubmit).not.toContain("勤務を訂正");
    expect(afterSubmit).not.toContain("非公開時給の人");
  });
});
