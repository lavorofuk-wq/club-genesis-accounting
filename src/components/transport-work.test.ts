import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0, drafts: new Map<string, unknown>(), serial: 0,
  days: {} as Record<string, Array<{ businessDate: string; amount: number; legacyInputIds: string[]; hasRecord: boolean }>>,
  attendance: {} as Record<string, string[]>, unresolved: {} as Record<string, Array<{ id: string; label: string; amount: number }>> }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return { ...actual,
    useState: <T,>(initial: T | (() => T)) => { const index = hooks.cursor++; if (!(index in hooks.values)) hooks.values[index] = typeof initial === "function" ? (initial as () => T)() : initial;
      return [hooks.values[index], (value: T | ((old: T) => T)) => { hooks.values[index] = typeof value === "function" ? (value as (old: T) => T)(hooks.values[index] as T) : value; }]; },
    useRef: <T,>(initial: T) => { const index = hooks.cursor++; if (!(index in hooks.values)) hooks.values[index] = { current: initial }; return hooks.values[index]; },
    useMemo: <T,>(factory: () => T) => factory(), useEffect: () => {}, useId: () => "transport-test",
  };
});
vi.mock("./update-drafts", () => ({
  useRecoverableState: <T,>(key: string, initial: T) => { if (!hooks.drafts.has(key)) hooks.drafts.set(key, initial);
    return [hooks.drafts.get(key), (value: T | ((old: T) => T)) => hooks.drafts.set(key, typeof value === "function" ? (value as (old: T) => T)(hooks.drafts.get(key) as T) : value)]; },
  useUpdateDraftBusy: vi.fn(),
}));
vi.mock("@/lib/firebase/repository", () => ({ saveCastTransportDay: vi.fn(), saveDriverTransportDay: vi.fn(), saveTransportSettings: vi.fn(), saveBeautyAllowanceDay: vi.fn() }));
vi.mock("@/lib/shop-client", () => ({ shopRequest: vi.fn() }));
vi.mock("@/lib/crypto-compat", () => ({ secureRandomUUID: () => "new_" + (++hooks.serial) }));
vi.mock("@/domain/transport", async (original) => {
  const actual = await original<typeof import("@/domain/transport")>();
  return { ...actual, transportAttendance: (_data: unknown, _month: string, id: string) => (hooks.attendance[id] || []).map((businessDate) => ({ businessDate, closingId: "closing", index: 0 })),
    transportCastDays: (_data: unknown, _month: string, id: string) => hooks.days[id] || [], transportUnresolvedLegacyInputs: (_data: unknown, _month: string, id: string) => hooks.unresolved[id] || [] };
});
import { saveCastTransportDay, saveDriverTransportDay, saveTransportSettings, saveBeautyAllowanceDay } from "@/lib/firebase/repository";
import { shopRequest } from "@/lib/shop-client";
import { BeautyAllowanceWork, BeautyCalendar } from "./beauty-allowance-work";
import { TransportWork, TransportCalendar, TransportAmountChoices, TransportModal, transportCalendarCells, shiftTransportMonth, transportSourceKey, transportPanelDirty } from "./transport-work";
import type { AccountingWorkspaceData } from "@/domain/month-accounting";

type Element = ReactElement<Record<string, any>>;
type Props = Parameters<typeof TransportWork>[0];
const month = "2026-10";
const date = month + "-02";
const user = { uid: "shop" } as Props["user"];
function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const value = node as Element; return [value, ...elements(value.props.children)];
}
function text(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object" || !("props" in node)) return "";
  const value = node as Element; return (value.props.title || "") + text(value.props.children);
}
function find(node: ReactNode, predicate: (element: Element) => boolean) { const value = elements(node).find(predicate); if (!value) throw new Error("対象の要素がありません"); return value; }
const button = (node: ReactNode, label: string) => find(node, (row) => row.type === "button" && text(row.props.children) === label);
const component = (node: ReactNode, type: unknown) => find(node, (row) => row.type === type);
const panel = () => hooks.drafts.get("store.transport.panel") as Record<string, any> | null;
function fixture(): AccountingWorkspaceData {
  return { casts: [{ id: "cast", name: "あい", status: "active" }, { id: "legacy", name: "旧記録あり", status: "active" }],
    archivedCasts: [], drivers: [{ id: "driver", name: "運転手", status: "active" }], closings: [], adjustments: [], monthStates: [], monthSnapshots: [],
    transportSettings: { revision: 4, castRegistrations: { cast: { amounts: [500, 1000] } }, remoteAmounts: [500, 1500] },
    transportMonths: { [month]: { revision: 8, casts: {}, drivers: {} } }, transportLegacyInputs: {}, transportLegacyRemote: {},
  } as unknown as AccountingWorkspaceData;
}
const run: Props["run"] = async (action) => { try { await action(); return true; } catch { return false; } };
function render(data = fixture(), busy = false, action = run) { hooks.cursor = 0; return TransportWork({ data, user, busy, run: action }); }
function openCalendar(data: AccountingWorkspaceData, kind: "cast" | "driver" = "cast", id = kind === "cast" ? "cast" : "driver") {
  hooks.drafts.set("store.transport.panel", { type: "calendar", kind, id, date: "", amount: null, originalAmount: null, entries: {}, originalEntries: {}, hadRecord: false,
    revision: 8, context: transportSourceKey(data, month) });
  component(render(data), TransportCalendar).props.onSelect(date);
}
function chooseAmount(data: AccountingWorkspaceData, amount: number) { component(render(data), TransportAmountChoices).props.onSelect(amount); }
beforeEach(() => {
  vi.clearAllMocks(); hooks.values = []; hooks.cursor = 0; hooks.serial = 0; hooks.drafts.clear(); hooks.drafts.set("store.transport.month", month);
  hooks.days = {}; hooks.unresolved = {}; hooks.attendance = { cast: [date], legacy: [date], driver: [date] };
  vi.mocked(saveCastTransportDay).mockReset(); vi.mocked(saveDriverTransportDay).mockReset(); vi.mocked(saveTransportSettings).mockReset();
});

describe("店舗の送迎・美容室の保存経路", () => {
  function shop(data: AccountingWorkspaceData) {
    hooks.cursor = 0;
    return TransportWork({ data, user, busy: false, run, shop: true });
  }
  it.each([true, false])("店舗の美容室手当は店舗用APIだけに可否%sを送る", async (eligible) => {
    const data = fixture();
    data.closings = [{ id: "closing", businessDate: date, status: "approved",
      casts: [{ masterId: "cast", kind: "regular", posCastId: "pos", beautyAllowance: 0 }] }] as AccountingWorkspaceData["closings"];
    data.beautyMonths = { [month]: { revision: 7, casts: {} } };
    hooks.drafts.set("store.beauty.month", month);
    const beauty = () => {
      hooks.cursor = 0;
      return BeautyAllowanceWork({ data, user, busy: false, run, shop: true });
    };
    find(beauty(), (row) => row.type === "button" && row.props.className === "transport-person" && text(row.props.children).startsWith("あい")).props.onClick();
    component(beauty(), BeautyCalendar).props.onSelect(date);
    button(beauty(), eligible ? "可（500円）" : "否（0円）").props.onClick();
    button(beauty(), "記録を保存").props.onClick();
    await vi.waitFor(() => expect(shopRequest).toHaveBeenCalledExactlyOnceWith("beauty", { month, id: "cast", date, eligible, revision: 7 }));
    expect(saveBeautyAllowanceDay).not.toHaveBeenCalled();
  });
  it.each(["cast", "driver"] as const)("店舗の%s保存では日付・金額・元の版だけを渡す", async (kind) => {
    const data = fixture();
    openCalendar(data, kind);
    chooseAmount(data, 500);
    button(shop(data), "記録を保存").props.onClick();
    await vi.waitFor(() => expect(shopRequest).toHaveBeenCalledExactlyOnceWith(kind === "cast" ? "castTransport" : "driverTransport", {
      month, id: kind, date, revision: 8, ...(kind === "cast" ? { amount: 500 } : { entries: { new_1: 500 } }),
    }));
    expect(saveCastTransportDay).not.toHaveBeenCalled();
    expect(saveDriverTransportDay).not.toHaveBeenCalled();
  });
  it("店舗の送迎登録を設定APIへ送り、他の登録・元の版も保持する", async () => {
    const data = fixture();
    button(shop(data), "キャスト送迎登録").props.onClick();
    button(shop(data), "旧記録あり").props.onClick();
    chooseAmount(data, 500);
    button(shop(data), "設定を保存").props.onClick();
    await vi.waitFor(() => expect(shopRequest).toHaveBeenCalledExactlyOnceWith("transportSettings", { month, settings: {
      revision: 4, castRegistrations: { cast: { amounts: [500, 1000] }, legacy: { amounts: [500] } }, remoteAmounts: [500, 1500],
    } }));
    expect(saveTransportSettings).not.toHaveBeenCalled();
  });
  it("店舗で承認記録の参照に失敗してもFirebase直書きに切り替えない", async () => {
    const data = fixture();
    vi.mocked(shopRequest).mockRejectedValueOnce(new Error("保存できません。"));
    openCalendar(data); chooseAmount(data, 1000);
    button(shop(data), "記録を保存").props.onClick();
    await vi.waitFor(() => expect(text(shop(data))).toContain("保存できません。"));
    expect(panel()?.amount).toBe(1000);
    expect(saveCastTransportDay).not.toHaveBeenCalled();
  });
});

describe("送迎カレンダー", () => {
  it("閏年と前後月を扱い、出勤日と記録日だけ選択できる", () => {
    expect(transportCalendarCells("2028-02").filter(Boolean)).toHaveLength(29);
    expect(transportCalendarCells("2026-02").filter(Boolean)).toHaveLength(28);
    expect(shiftTransportMonth("2026-01", -1)).toBe("2025-12");
    expect(shiftTransportMonth("2026-12", 1)).toBe("2027-01");
    const selected = vi.fn();
    const node = TransportCalendar({ month, attendance: [date], records: { "2026-10-03": { amount: 1500, count: 2 } }, selected: date, disabled: false, onSelect: selected });
    const day = (value: string) => find(node, (row) => row.type === "button" && row.props["aria-label"].startsWith(value));
    expect(day(date).props["aria-pressed"]).toBe(true);
    expect(day("2026-10-01").props.disabled).toBe(true);
    day("2026-10-01").props.onClick(); expect(selected).not.toHaveBeenCalled();
    expect(day("2026-10-03").props["aria-label"]).toContain("2件");
    day("2026-10-03").props.onClick(); expect(selected).toHaveBeenCalledWith("2026-10-03");
  });
  it("候補金額は指定の4種類で、無効時にイベントを実行しない", () => {
    const select = vi.fn();
    const node = TransportAmountChoices({ selected: [500, 1500], multiple: true, disabled: true, onSelect: select });
    const buttons = elements(node).filter((row) => row.type === "button");
    expect(buttons).toHaveLength(4); expect(buttons.filter((row) => row.props["aria-pressed"])).toHaveLength(2);
    buttons.forEach((row) => row.props.onClick()); expect(select).not.toHaveBeenCalled();
  });
});

describe("送迎登録・記録の操作", () => {
  it("旧記録のある未登録キャストを表示し、旧合計から選択した1日額へ編集する", async () => {
    const data = fixture(); hooks.days.legacy = [{ businessDate: date, amount: 2500, legacyInputIds: ["old"], hasRecord: true }];
    expect(text(render(data))).toContain("旧記録あり"); expect(text(render(data))).toContain("送迎記録あり・未登録");
    openCalendar(data, "cast", "legacy"); expect(panel()?.amount).toBe(2500);
    expect(component(render(data), TransportAmountChoices).props.amounts).toEqual([500, 1000, 1500, 2000]);
    chooseAmount(data, 1500); button(render(data), "記録を保存").props.onClick();
    await vi.waitFor(() => expect(saveCastTransportDay).toHaveBeenCalledExactlyOnceWith(month, "legacy", date, 1500, 8, user));
  });
  it("対象月に旧送迎記録があると登録削除をシステム内警告で止める", () => {
    const data = fixture(); hooks.days.cast = [{ businessDate: date, amount: 500, legacyInputIds: [], hasRecord: true }];
    hooks.drafts.set("store.transport.panel", { type: "castInfo", id: "cast", amounts: [500, 1000], original: [500, 1000], revision: 4, context: transportSourceKey(data, month) });
    button(render(data), "送迎登録を削除").props.onClick();
    expect(text(render(data))).toContain("当月に送迎記録があるため削除できません");
    expect(saveTransportSettings).not.toHaveBeenCalled();
  });
  it("未保存の月移動はモーダル確認し、取消で入力を保持する", () => {
    const data = fixture(); openCalendar(data); chooseAmount(data, 1000);
    find(render(data), (row) => row.type === "input" && row.props.type === "month").props.onChange({ target: { value: "2026-11" } });
    expect(text(render(data))).toContain("保存していない入力を破棄して移動しますか");
    button(render(data), "戻る").props.onClick();
    expect(panel()?.amount).toBe(1000); expect(hooks.drafts.get("store.transport.month")).toBe(month);
    find(render(data), (row) => row.type === "input" && row.props.type === "month").props.onChange({ target: { value: "2026-11" } });
    button(render(data), "破棄して移動").props.onClick();
    expect(hooks.drafts.get("store.transport.month")).toBe("2026-11"); expect(panel()?.date).toBe("");
  });
  it.each(["busy", "closed", "closing", "stale"] as const)("%sでは記録保存イベントを直接呼んでも保存しない", (mode) => {
    const data = fixture(); openCalendar(data); chooseAmount(data, 1000);
    if (mode === "closed" || mode === "closing") data.monthStates = [{ month, status: mode, revision: 1 }] as never;
    if (mode === "stale") data.transportMonths![month].revision++;
    const node = render(data, mode === "busy");
    const save = button(node, "記録を保存"); expect(save.props.disabled).toBe(true); save.props.onClick();
    expect(saveCastTransportDay).not.toHaveBeenCalled(); expect(panel()?.amount).toBe(1000);
  });
  it("保存エラー時に記録の入力と元の版を保持する", async () => {
    const data = fixture(); openCalendar(data); chooseAmount(data, 1000);
    vi.mocked(saveCastTransportDay).mockRejectedValue(new Error("他の端末で更新されました"));
    button(render(data), "記録を保存").props.onClick();
    await vi.waitFor(() => expect(text(render(data))).toContain("他の端末で更新されました"));
    expect(panel()?.amount).toBe(1000); expect(panel()?.revision).toBe(8);
  });
  it("同一日の遠方手当を同じ金額でも別の明細として追加する", async () => {
    const data = fixture(); data.transportLegacyRemote = { [month]: { driver: 3000 } };
    openCalendar(data, "driver"); chooseAmount(data, 500); chooseAmount(data, 500);
    expect(panel()?.entries).toEqual({ new_1: 500, new_2: 500 });
    expect(text(render(data))).toContain("既存の月額遠方手当");
    button(render(data), "記録を保存").props.onClick();
    await vi.waitFor(() => expect(saveDriverTransportDay).toHaveBeenCalledExactlyOnceWith(month, "driver", date, { new_1: 500, new_2: 500 }, 8, user));
    expect(data.transportLegacyRemote[month].driver).toBe(3000);
  });
  it("遠方手当の一つを変更・削除しても同日別明細を保持する", async () => {
    const data = fixture(); data.transportMonths![month].drivers.driver = { [date]: { entries: { one: 500, two: 1500, three: 500 }, attendanceClosingId: "closing", attendanceIndex: 0 } };
    openCalendar(data, "driver");
    find(render(data), (row) => row.type === "select" && row.props["aria-label"] === "1件目の遠方手当").props.onChange({ target: { value: "1500" } });
    find(render(data), (row) => row.type === "button" && row.props["aria-label"] === "2件目の遠方手当を削除").props.onClick();
    button(render(data), "記録を保存").props.onClick();
    await vi.waitFor(() => expect(saveDriverTransportDay).toHaveBeenCalledWith(month, "driver", date, { one: 1500, three: 500 }, 8, user));
    expect(data.transportMonths![month].drivers.driver[date].entries).toEqual({ one: 500, two: 1500, three: 500 });
  });
  it("記録済み送迎は削除確認後に0を保存し、元の旧記録を直接変更しない", async () => {
    const data = fixture(); hooks.days.cast = [{ businessDate: date, amount: 1500, legacyInputIds: ["legacy"], hasRecord: true }];
    openCalendar(data); button(render(data), "この日の記録を削除").props.onClick();
    expect(saveCastTransportDay).not.toHaveBeenCalled(); button(render(data), "削除する").props.onClick();
    await vi.waitFor(() => expect(saveCastTransportDay).toHaveBeenCalledExactlyOnceWith(month, "cast", date, 0, 8, user));
    expect(hooks.days.cast[0].amount).toBe(1500);
  });
});


describe("日付未解決の旧送迎・継続入力", () => {
  it("日付未解決の旧送迎を隠さず、カレンダーに推測日付を作らず登録削除を止める", () => {
    const data = fixture(); hooks.unresolved.cast = [{ id: "unknown", label: "保存済み送迎代", amount: 2500 }];
    expect(text(render(data))).toContain("日付確認待ち");
    openCalendar(data); expect(text(render(data))).toContain("日付を確認できない送迎代");
    expect(component(render(data), TransportCalendar).props.records).toEqual({});
    hooks.drafts.set("store.transport.panel", { type: "castInfo", id: "cast", amounts: [500, 1000], original: [500, 1000], revision: 4, context: transportSourceKey(data, month) });
    button(render(data), "送迎登録を削除").props.onClick();
    expect(text(render(data))).toContain("当月に送迎記録があるため削除できません");
    expect(saveTransportSettings).not.toHaveBeenCalled();
  });
  it("記録保存後は同じキャストのカレンダーで次の日を続けて入力できる", async () => {
    const data = fixture(); openCalendar(data); chooseAmount(data, 500);
    button(render(data), "記録を保存").props.onClick();
    await vi.waitFor(() => expect(panel()?.date).toBe(""));
    expect(panel()?.type).toBe("calendar"); expect(panel()?.id).toBe("cast");
    data.transportMonths![month].revision = 9;
    expect(text(render(data))).not.toContain("元データが更新されました");
    component(render(data), TransportCalendar).props.onSelect(date);
    expect(panel()?.revision).toBe(9);
  });
  it("遠方手当候補の変更は既存のキャスト設定を保ち、設定世代を渡す", async () => {
    const data = fixture(); button(render(data), "遠方手当").props.onClick();
    chooseAmount(data, 1000); button(render(data), "設定を保存").props.onClick();
    await vi.waitFor(() => expect(saveTransportSettings).toHaveBeenCalledExactlyOnceWith({
      revision: 4, castRegistrations: { cast: { amounts: [500, 1000] } }, remoteAmounts: [500, 1000, 1500],
    }, month, user));
  });
});


describe("再送後の出勤根拠の更新", () => {
  it.each(["cast", "driver"] as const)("%s は同額・同明細でも出勤配列位置を保存し直せる", async (kind) => {
    const data = fixture();
    if (kind === "cast") {
      data.transportSettings!.castRegistrations.cast.amounts = [500];
      data.transportMonths![month].casts.cast = { [date]: { amount: 500, legacyInputIds: [], attendanceClosingId: "closing", attendanceIndex: 2 } };
      hooks.days.cast = [{ businessDate: date, amount: 500, legacyInputIds: [], hasRecord: true }];
    } else {
      data.transportMonths![month].drivers.driver = { [date]: { entries: { one: 500 }, attendanceClosingId: "closing", attendanceIndex: 2 } };
    }
    openCalendar(data, kind);
    expect(text(render(data))).toContain("出勤情報が更新されています");
    const save = button(render(data), "記録を保存");
    expect(save.props.disabled).toBe(false); save.props.onClick();
    await vi.waitFor(() => expect(kind === "cast" ? saveCastTransportDay : saveDriverTransportDay).toHaveBeenCalledOnce());
  });
});


describe("退店後の記録整理と未登録日の案内", () => {
  it("退店キャストは金額を変更できず、保存済みの送迎記録だけ削除できる", async () => {
    const data = fixture(); data.casts[0].status = "departed";
    hooks.days.cast = [{ businessDate: date, amount: 1500, legacyInputIds: [], hasRecord: true }];
    openCalendar(data);
    expect(component(render(data), TransportAmountChoices).props.disabled).toBe(true);
    expect(button(render(data), "記録を保存").props.disabled).toBe(true);
    const remove = button(render(data), "この日の記録を削除");
    expect(remove.props.disabled).toBe(false); remove.props.onClick();
    button(render(data), "削除する").props.onClick();
    await vi.waitFor(() => expect(saveCastTransportDay).toHaveBeenCalledExactlyOnceWith(month, "cast", date, 0, 8, user));
  });
  it("対象月に記録がない退店キャストの既存登録を削除できる", async () => {
    const data = fixture(); data.casts[0].status = "departed";
    hooks.drafts.set("store.transport.panel", { type: "castMenu", id: "cast" });
    const edit = find(render(data), (row) => row.type === "button" && text(row.props.children).startsWith("送迎情報編集"));
    expect(edit.props.disabled).toBe(false); edit.props.onClick();
    expect(component(render(data), TransportAmountChoices).props.disabled).toBe(true);
    expect(button(render(data), "設定を保存").props.disabled).toBe(true);
    button(render(data), "送迎登録を削除").props.onClick();
    button(render(data), "削除する").props.onClick();
    await vi.waitFor(() => expect(saveTransportSettings).toHaveBeenCalledExactlyOnceWith({
      revision: 4, castRegistrations: {}, remoteAmounts: [500, 1500],
    }, month, user));
  });
  it("退店キャストでも対象月の記録がある間は登録を削除できない", () => {
    const data = fixture(); data.casts[0].status = "departed";
    hooks.days.cast = [{ businessDate: date, amount: 500, legacyInputIds: [], hasRecord: true }];
    hooks.drafts.set("store.transport.panel", { type: "castInfo", id: "cast", amounts: [500, 1000], original: [500, 1000], revision: 4, context: transportSourceKey(data, month) });
    button(render(data), "送迎登録を削除").props.onClick();
    expect(text(render(data))).toContain("当月に送迎記録があるため削除できません");
    expect(saveTransportSettings).not.toHaveBeenCalled();
  });
  it("旧記録だけの未登録者は新規日に登録を案内し、拒否される記録保存へ進ませない", () => {
    const data = fixture(); hooks.days.legacy = [{ businessDate: "2026-10-01", amount: 500, legacyInputIds: ["old"], hasRecord: true }];
    openCalendar(data, "cast", "legacy");
    expect(component(render(data), TransportAmountChoices).props.disabled).toBe(true);
    expect(button(render(data), "記録を保存").props.disabled).toBe(true);
    expect(text(render(data))).toContain("先に送迎情報を登録してください");
    button(render(data), "記録を保存").props.onClick(); expect(saveCastTransportDay).not.toHaveBeenCalled();
    button(render(data), "送迎情報を登録").props.onClick();
    expect(panel()?.type).toBe("register"); expect(panel()?.id).toBe("legacy");
  });
  it("同じ保存ボタンを連続で呼んでも一回だけ保存する", async () => {
    const data = fixture(); openCalendar(data); chooseAmount(data, 1000);
    let resolve!: () => void;
    const pending = new Promise<void>((done) => { resolve = done; });
    vi.mocked(saveCastTransportDay).mockReturnValue(pending);
    const save = button(render(data), "記録を保存");
    save.props.onClick(); save.props.onClick();
    expect(saveCastTransportDay).toHaveBeenCalledTimes(1);
    resolve(); await vi.waitFor(() => expect(panel()?.date).toBe(""));
  });
});


describe("削除済みドライバー・確認中の状態変更", () => {
  it("削除済みドライバーは金額を変更できず、残った日別記録だけ削除できる", async () => {
    const data = fixture(); data.drivers = [];
    data.transportMonths![month].drivers.driver = { [date]: { entries: { one: 500 }, attendanceClosingId: "closing", attendanceIndex: 0 } };
    openCalendar(data, "driver");
    expect(component(render(data), TransportAmountChoices).props.disabled).toBe(true);
    expect(button(render(data), "記録を保存").props.disabled).toBe(true);
    expect(text(render(data))).toContain("ドライバーの登録が削除されている");
    button(render(data), "この日の記録を削除").props.onClick();
    button(render(data), "削除する").props.onClick();
    await vi.waitFor(() => expect(saveDriverTransportDay).toHaveBeenCalledExactlyOnceWith(month, "driver", date, {}, 8, user));
  });
  it("登録が残る退店ドライバーは過去の出勤日の遠方手当を変更できる", async () => {
    const data = fixture(); data.drivers[0].status = "departed";
    data.transportMonths![month].drivers.driver = { [date]: { entries: { one: 500 }, attendanceClosingId: "closing", attendanceIndex: 0 } };
    openCalendar(data, "driver");
    chooseAmount(data, 1500); button(render(data), "記録を保存").props.onClick();
    await vi.waitFor(() => expect(saveDriverTransportDay).toHaveBeenCalledWith(month, "driver", date, { one: 500, new_1: 1500 }, 8, user));
  });
  it.each(["closed", "stale"] as const)("削除確認中の%s変更を説明し、削除ボタンとイベントを止める", (condition) => {
    const data = fixture(); hooks.days.cast = [{ businessDate: date, amount: 500, legacyInputIds: [], hasRecord: true }];
    openCalendar(data); button(render(data), "この日の記録を削除").props.onClick();
    if (condition === "closed") data.monthStates = [{ month, status: "closed", revision: 1 }] as never;
    else data.transportMonths![month].revision = 9;
    const node = render(data), remove = button(node, "削除する");
    expect(remove.props.disabled).toBe(true); remove.props.onClick();
    expect(text(node)).toContain(condition === "closed" ? "月次確定処理中・確定済みのため削除できません" : "元データが更新されています");
    expect(saveCastTransportDay).not.toHaveBeenCalled();
  });
});

describe("退店キャストの出勤根拠だけの修復", () => {
  function departedSourceDrift() {
    const data = fixture(); data.casts[0].status = "departed";
    data.transportSettings!.castRegistrations.cast.amounts = [1000];
    data.transportMonths![month].casts.cast = { [date]: { amount: 500, legacyInputIds: [], attendanceClosingId: "closing", attendanceIndex: 2 } };
    hooks.days.cast = [{ businessDate: date, amount: 500, legacyInputIds: [], hasRecord: true }];
    return data;
  }
  it("候補外の既存額を変更せず、退店後も再送でずれた本人出勤の根拠を更新できる", async () => {
    const data = departedSourceDrift(); openCalendar(data);
    const node = render(data);
    expect(component(node, TransportAmountChoices).props.disabled).toBe(true);
    expect(button(node, "記録を保存").props.disabled).toBe(true);
    const repair = button(node, "同じ金額で出勤情報を更新");
    expect(repair.props.disabled).toBe(false); repair.props.onClick();
    await vi.waitFor(() => expect(saveCastTransportDay).toHaveBeenCalledExactlyOnceWith(month, "cast", date, 500, 8, user));
    expect(data.transportMonths![month].casts.cast[date].amount).toBe(500);
  });
  it.each(["deleted", "missing", "legacy", "zero", "noAttendance", "sameSource", "changedDraft"] as const)("%s は根拠修復で新規・変更を許可しない", (condition) => {
    const data = departedSourceDrift();
    if (condition === "deleted") data.casts[0].deletedAt = "2026-10-03T00:00:00.000Z";
    if (condition === "missing") { data.archivedCasts = [data.casts[0]]; data.casts = data.casts.slice(1); }
    if (condition === "legacy") delete data.transportMonths![month].casts.cast;
    if (condition === "zero") { data.transportMonths![month].casts.cast[date].amount = 0; hooks.days.cast[0].amount = 0; }
    if (condition === "noAttendance") hooks.attendance.cast = [];
    if (condition === "sameSource") data.transportMonths![month].casts.cast[date].attendanceIndex = 0;
    openCalendar(data);
    if (condition === "changedDraft") hooks.drafts.set("store.transport.panel", { ...panel(), amount: 1000 });
    const node = render(data);
    expect(text(node)).not.toContain("同じ金額で出勤情報を更新");
    expect(button(node, "記録を保存").props.disabled).toBe(true);
    button(node, "記録を保存").props.onClick(); expect(saveCastTransportDay).not.toHaveBeenCalled();
  });
  it.each(["busy", "closed", "closing", "stale"] as const)("根拠修復も%s時は保存できない", (condition) => {
    const data = departedSourceDrift(); openCalendar(data);
    if (condition === "closed" || condition === "closing") data.monthStates = [{ month, status: condition, revision: 1 }] as never;
    if (condition === "stale") data.transportMonths![month].revision++;
    const node = render(data, condition === "busy");
    const repair = button(node, "同じ金額で出勤情報を更新");
    expect(repair.props.disabled).toBe(true); repair.props.onClick(); expect(saveCastTransportDay).not.toHaveBeenCalled();
  });
});

describe("キャスト送迎の自由金額登録", () => {
  function openSettings(data: AccountingWorkspaceData) {
    hooks.drafts.set("store.transport.panel", { type: "castMenu", id: "cast" });
    find(render(data), (row) => row.type === "button" && text(row.props.children).startsWith("送迎情報編集")).props.onClick();
  }
  const customInput = (node: ReactNode) => find(node, (row) => row.type === "input" && row.props["aria-label"] === "自由入力の送迎金額");
  function enterAmount(data: AccountingWorkspaceData, value: string) { customInput(render(data)).props.onChange({ target: { value } }); }

  it("従来の選択肢を残して2500円を登録し、遠方手当と保存済み日別記録を維持する", async () => {
    const data = fixture(); const before = structuredClone(data);
    button(render(data), "キャスト送迎登録").props.onClick();
    button(render(data), "旧記録あり").props.onClick();
    chooseAmount(data, 500); enterAmount(data, "2500"); button(render(data), "金額を追加").props.onClick();
    expect(component(render(data), TransportAmountChoices).props.amounts).toEqual([500, 1000, 1500, 2000, 2500]);
    expect(panel()?.amounts).toEqual([500, 2500]); expect(panel()?.customAmount).toBe("");
    button(render(data), "設定を保存").props.onClick();
    await vi.waitFor(() => expect(saveTransportSettings).toHaveBeenCalledExactlyOnceWith({ revision: 4,
      castRegistrations: { cast: { amounts: [500, 1000] }, legacy: { amounts: [500, 2500] } }, remoteAmounts: [500, 1500],
    }, month, user));
    expect(data).toEqual(before);
  });
  it("登録済み・追加直後のカスタム金額を解除して再選択できる", () => {
    const data = fixture(); data.transportSettings!.castRegistrations.cast.amounts = [500, 3000]; openSettings(data);
    chooseAmount(data, 3000);
    expect(component(render(data), TransportAmountChoices).props.amounts).toContain(3000);
    chooseAmount(data, 3000); expect(panel()?.amounts).toEqual([500, 3000]);
    enterAmount(data, "2500"); button(render(data), "金額を追加").props.onClick(); chooseAmount(data, 2500);
    expect(component(render(data), TransportAmountChoices).props.amounts).toContain(2500);
    chooseAmount(data, 2500); expect(panel()?.amounts).toEqual([500, 2500, 3000]);
  });
  it.each(["", "0", "-500", "2501", "2500.5", "Infinity", "abc", "9007199254741000"])("不正な自由入力 %s を丸めず保持して追加を拒否する", (amount) => {
    const data = fixture(); openSettings(data); enterAmount(data, amount);
    button(render(data), "金額を追加").props.onClick();
    expect(text(render(data))).toContain("500円以上・500円単位");
    expect(panel()?.amounts).toEqual([500, 1000]); expect(panel()?.customAmount).toBe(amount);
    expect(saveTransportSettings).not.toHaveBeenCalled();
  });
  it("選択済みの同額を追加すると説明し、重複登録しない", () => {
    const data = fixture(); openSettings(data); enterAmount(data, "500");
    button(render(data), "金額を追加").props.onClick();
    expect(text(render(data))).toContain("この金額は選択済みです"); expect(panel()?.amounts).toEqual([500, 1000]);
  });
  it("自由入力と既存ボタンの両方で5種類目を拒否し、解除後は追加できる", () => {
    const data = fixture(); openSettings(data); chooseAmount(data, 1500); chooseAmount(data, 2000);
    enterAmount(data, "2500"); button(render(data), "金額を追加").props.onClick();
    expect(text(render(data))).toContain("最大4種類"); expect(panel()?.amounts).toEqual([500, 1000, 1500, 2000]);
    chooseAmount(data, 500); button(render(data), "金額を追加").props.onClick();
    expect(panel()?.amounts).toEqual([1000, 1500, 2000, 2500]);
    chooseAmount(data, 500); expect(text(render(data))).toContain("最大4種類");
    expect(panel()?.amounts).toEqual([1000, 1500, 2000, 2500]);
  });
  it("追加前の入力は下書きに保持し、保存や画面移動で黙って破棄しない", () => {
    const data = fixture(); openSettings(data); enterAmount(data, "4500");
    expect(transportPanelDirty(panel() as never)).toBe(true);
    button(render(data), "設定を保存").props.onClick();
    expect(saveTransportSettings).not.toHaveBeenCalled(); expect(text(render(data))).toContain("「金額を追加」を押してから保存");
    hooks.values = []; hooks.cursor = 0;
    expect(customInput(render(data)).props.value).toBe("4500");
    component(render(data), TransportModal).props.onClose();
    expect(text(render(data))).toContain("保存していない入力を破棄して移動しますか");
    button(render(data), "戻る").props.onClick(); expect(customInput(render(data)).props.value).toBe("4500");
    component(render(data), TransportModal).props.onClose(); button(render(data), "破棄して移動").props.onClick(); expect(panel()).toBeNull();
  });
  it.each(["busy", "closed", "closing", "stale", "departed"] as const)("%sでは自由入力・追加・設定変更のイベントを直接呼んでも変更しない", (mode) => {
    const data = fixture(); openSettings(data); enterAmount(data, "2500");
    if (mode === "closed" || mode === "closing") data.monthStates = [{ month, status: mode, revision: 1 }] as never;
    if (mode === "stale") data.transportSettings!.revision++;
    if (mode === "departed") data.casts[0].status = "departed";
    const node = render(data, mode === "busy"), input = customInput(node), add = button(node, "金額を追加");
    expect(input.props.disabled).toBe(true); expect(add.props.disabled).toBe(true);
    input.props.onChange({ target: { value: "3000" } }); add.props.onClick();
    component(node, TransportAmountChoices).props.onSelect(1500); button(node, "設定を保存").props.onClick();
    expect(panel()?.customAmount).toBe("2500"); expect(panel()?.amounts).toEqual([500, 1000]); expect(saveTransportSettings).not.toHaveBeenCalled();
  });
  it("日別は登録した自由金額を選択して保存し、直接入力欄は表示しない", async () => {
    const data = fixture(); data.transportSettings!.castRegistrations.cast.amounts = [500, 2500, 4500]; openCalendar(data);
    expect(component(render(data), TransportAmountChoices).props.amounts).toEqual([500, 2500, 4500]);
    expect(elements(render(data)).some((row) => row.props["aria-label"] === "自由入力の送迎金額")).toBe(false);
    chooseAmount(data, 4500); button(render(data), "記録を保存").props.onClick();
    await vi.waitFor(() => expect(saveCastTransportDay).toHaveBeenCalledExactlyOnceWith(month, "cast", date, 4500, 8, user));
  });
  it("ドライバー設定は従来4候補だけで自由入力を追加しない", () => {
    const data = fixture(); button(render(data), "遠方手当").props.onClick();
    expect(component(render(data), TransportAmountChoices).props.amounts).toEqual([500, 1000, 1500, 2000]);
    expect(elements(render(data)).some((row) => row.props["aria-label"] === "自由入力の送迎金額")).toBe(false);
    chooseAmount(data, 2500); expect(panel()?.amounts).toEqual([500, 1500]);
  });
});
