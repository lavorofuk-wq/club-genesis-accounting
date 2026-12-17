import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  values: [] as unknown[], cursor: 0, cleanups: [] as (() => void)[], effects: [] as Array<() => (() => void) | void>,
  ranking: { rows: [{ id: "cast", name: "花子", rank: 1, totalSales: 0 }], rosterMissing: false },
  build: vi.fn(), create: vi.fn(), serialize: vi.fn(), download: vi.fn(), pdf: vi.fn(), downloadPdf: vi.fn(), busy: vi.fn(),
}));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const index = harness.cursor++;
      if (!(index in harness.values)) harness.values[index] = typeof initial === "function" ? (initial as () => T)() : initial;
      return [harness.values[index], (value: T) => { harness.values[index] = value; }];
    },
    useRef: <T,>(initial: T) => {
      const index = harness.cursor++;
      if (!(index in harness.values)) harness.values[index] = { current: initial };
      return harness.values[index];
    },
    useEffect: (effect: () => (() => void) | void) => {
      const index = harness.cursor++;
      if (!(index in harness.values)) {
        harness.values[index] = true;
        harness.effects.push(effect);
        const cleanup = effect();
        if (cleanup) harness.cleanups.push(cleanup);
      }
    },
    useMemo: <T,>(factory: () => T) => factory(),
  };
});
vi.mock("./update-drafts", () => ({ useUpdateDraftBusy: harness.busy }));
vi.mock("@/lib/shop-client", () => ({ shopRequest: vi.fn() }));
vi.mock("@/domain/cast-sales-ranking", async (original) => ({ ...await original<typeof import("@/domain/cast-sales-ranking")>(), buildCastSalesRanking: harness.build }));
vi.mock("@/lib/xlsx/cast-sales-ranking", () => ({ createCastSalesRankingWorkbook: harness.create }));
vi.mock("@/lib/xlsx/receipt-template", () => ({ downloadReceiptFile: harness.download }));
vi.mock("@/lib/pdf/cast-sales-ranking", () => ({ createCastSalesRankingPdf: harness.pdf }));
vi.mock("@/lib/pdf/download", () => ({ downloadRankingPdf: harness.downloadPdf }));
import { CastSalesRankingExport } from "./cast-sales-ranking-export";
import { ShopRanking } from "./shop-ranking";
import { shopRequest } from "@/lib/shop-client";

type Props = Parameters<typeof CastSalesRankingExport>[0];
type Element = ReactElement<Record<string, any>>;
function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as Element;
  return [element, ...elements(element.props.action as ReactNode), ...elements(element.props.children as ReactNode)];
}
function button(node: ReactNode, label?: string) {
  const result = elements(node).find((element) => element.type === "button" && (label === undefined || text(element.props.children) === label));
  if (!result) throw new Error("出力ボタンが見つかりません。");
  return result;
}
function text(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object" || !("props" in node)) return "";
  const element = node as Element;
  return [element.props.title, element.props.description, text(element.props.children)].filter(Boolean).join(" ");
}
function notice(node: ReactNode) {
  return elements(node).find((element) => element.props.role === "status")?.props.children as string | undefined;
}
const props = (): Props => ({
  results: { castSalesReports: [], castRewards: [] },
  roster: { schemaVersion: 1, entries: [{ id: "cast", name: "花子" }] },
  month: "2026-09", sourceLabel: "未確定", disabledReason: "",
});
function render(value = props()) { harness.cursor = 0; return CastSalesRankingExport(value); }
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const book = () => ({ xlsx: { writeBuffer: harness.serialize } });
beforeEach(() => {
  vi.clearAllMocks(); harness.values = []; harness.cursor = 0; harness.cleanups = []; harness.effects = [];
  harness.ranking = { rows: [{ id: "cast", name: "花子", rank: 1, totalSales: 0 }], rosterMissing: false };
  harness.build.mockImplementation(() => harness.ranking);
  harness.create.mockResolvedValue(book());
  harness.serialize.mockResolvedValue(new Uint8Array([1, 2, 3]).buffer);
  harness.pdf.mockResolvedValue(new Uint8Array([4, 5, 6]));
});

describe("店舗の順位表の対象月と表示制御", () => {
  const month = "2026-09";
  function target() {
    harness.cursor = 0;
    const tree = ShopRanking({ busy: false });
    const field = elements(tree).find((element) => element.type === "input" && element.props.type === "month")!;
    field.props.onChange({ target: { value: month } });
    harness.cursor = 0;
    const selected = ShopRanking({ busy: false });
    const panel = elements(selected).find((element) => element.props.month === month)!;
    const component = panel.type as (props: Element["props"]) => ReactElement;
    const cursor = harness.cursor;
    return () => { harness.cursor = cursor; return component(panel.props); };
  }

  it.each(["open", "closed"])("選択月の集計結果だけで出力部を開く（%s）", async (status) => {
    vi.mocked(shopRequest).mockResolvedValueOnce({ month, status, ranking: harness.ranking });
    const view = target();
    expect(text(view())).toContain("読み込んでいます");
    await vi.waitFor(() => expect(view().type).toBe(CastSalesRankingExport));
    expect(shopRequest).toHaveBeenCalledExactlyOnceWith("ranking", { month });
    expect(view().props).toEqual({ month, preparedRanking: harness.ranking, disabledReason: "",
      sourceLabel: status === "open" ? "承認済みデータ（未確定）" : "月次確定済み" });
  });

  it.each(["wrongMonth", "error", "unavailable", "missingRows"])("不正応答・エラーでは出力や詳細の開示をしない（%s）", async (mode) => {
    if (mode === "error") vi.mocked(shopRequest).mockRejectedValueOnce(new Error("非公開の情報"));
    else vi.mocked(shopRequest).mockResolvedValueOnce({
      month: mode === "wrongMonth" ? "2026-08" : month,
      status: mode === "unavailable" ? "unavailable" : "open",
      ranking: mode === "missingRows" ? {} : harness.ranking,
    });
    const view = target();
    view();
    await vi.waitFor(() => expect(text(view())).toContain("順位表を取得できませんでした"));
    expect(text(view())).not.toContain("非公開");
    expect(view().type).not.toBe(CastSalesRankingExport);
  });
});

describe("順位表のPDF出力とキャスト除外", () => {
  const pdfButton = (node: ReactNode) => button(node, "売上順位表をPDF出力");
  const pickerButton = (node: ReactNode) => button(node, "除外するキャストを選択");
  const checkbox = (node: ReactNode, id: string) => {
    const found = elements(node).find((element) => element.type === "input" && element.props["data-cast-id"] === id);
    if (!found) throw new Error("除外チェックが見つかりません。");
    return found;
  };
  function openPicker(value: Props) { pickerButton(render(value)).props.onClick(); }
  const closePicker = (value: Props) => button(render(value), "選択を完了").props.onClick();
  const setup = () => {
    harness.ranking.rows = [
      { id: "a", name: "同じ名前", rank: 1, totalSales: 3000 },
      { id: "b", name: "同じ名前", rank: 2, totalSales: 2000 },
      { id: "c", name: "三人目", rank: 2, totalSales: 2000 },
      { id: "zero", name: "出勤なし", rank: 4, totalSales: 0 },
    ];
  };
  const replayEffects = () => {
    harness.cleanups.forEach((cleanup) => cleanup()); harness.cleanups = [];
    harness.effects.forEach((effect) => { const cleanup = effect(); if (cleanup) harness.cleanups.push(cleanup); });
  };

  it("店舗の集計済み順位表だけで除外・再採番・両形式の出力ができる", async () => {
    setup();
    const value: Props = { month: "2026-09", sourceLabel: "未確定", disabledReason: "",
      preparedRanking: { ...harness.ranking, rows: harness.ranking.rows.map((row) => ({
        ...row, honShimeiSales: row.totalSales, jonaiExtensionSales: 0, additionalSales: 0, honShimeiCount: 1,
        banaiShimeiCount: 0, dohanCount: 0, hours: 5,
      })) } };
    openPicker(value);
    checkbox(render(value), "a").props.onChange();
    closePicker(value);
    button(render(value)).props.onClick();
    await vi.waitFor(() => expect(harness.download).toHaveBeenCalledOnce());
    pdfButton(render(value)).props.onClick();
    await vi.waitFor(() => expect(harness.downloadPdf).toHaveBeenCalledOnce());
    expect(harness.build).not.toHaveBeenCalled();
    expect(harness.create.mock.calls[0][0].rows).toMatchObject([{ id: "b", rank: 1 }, { id: "c", rank: 1 }, { id: "zero", rank: 3 }]);
    expect(harness.pdf.mock.calls[0][0]).toEqual(harness.create.mock.calls[0][0]);
  });

  it.each(["xlsx", "pdf"] as const)("StrictMode相当の初回effect再実行後も初回の%s出力ボタンが機能する", async (format) => {
    const value = props(), initial = render(value);
    replayEffects();
    (format === "xlsx" ? button(initial) : pdfButton(initial)).props.onClick();
    await vi.waitFor(() => expect(format === "xlsx" ? harness.download : harness.downloadPdf).toHaveBeenCalledOnce());
    expect(notice(render(value))).toContain("1名分出力しました");
  });
  it("PDF生成中にeffectが再セットアップされても中断前のファイルは保存しない", async () => {
    const value = props(), pending = deferred<Uint8Array>(); harness.pdf.mockReturnValueOnce(pending.promise);
    pdfButton(render(value)).props.onClick(); await vi.waitFor(() => expect(harness.pdf).toHaveBeenCalledOnce());
    replayEffects();
    expect(() => harness.pdf.mock.calls[0][2]()).toThrow("出力中に対象月");
    pending.resolve(new Uint8Array([1]));
    await vi.waitFor(() => expect(notice(render(value))).toContain("出力中に対象月"));
    expect(harness.downloadPdf).not.toHaveBeenCalled();
  });

  it("既存XLSXに加えてPDFを直接保存し、専用helperへPDFファイル名を渡す", async () => {
    const value = props(); pdfButton(render(value)).props.onClick();
    await vi.waitFor(() => expect(harness.downloadPdf).toHaveBeenCalledOnce());
    expect(harness.pdf).toHaveBeenCalledWith(harness.ranking, value.month, expect.any(Function));
    expect(harness.downloadPdf).toHaveBeenCalledWith(new Uint8Array([4, 5, 6]), "GENESIS売上順位表_2026-09.pdf");
    expect(harness.create).not.toHaveBeenCalled(); expect(harness.download).not.toHaveBeenCalled();
  });
  it("ID単位で除外し、PDF・XLSXへ同じ再順位結果を渡して元の名簿・金額を変更しない", async () => {
    setup(); const value = props(), original = structuredClone(harness.ranking), inputs = structuredClone(value);
    openPicker(value); checkbox(render(value), "a").props.onChange();
    expect(checkbox(render(value), "a").props.checked).toBe(true);
    expect(checkbox(render(value), "b").props.checked).toBe(false);
    expect(text(render(value))).toContain("元 1位"); expect(text(render(value))).toContain("￥3,000");
    expect(text(render(value))).toContain("識別ID: a"); expect(text(render(value))).toContain("識別ID: b");
    expect(text(render(value))).not.toContain("識別ID: zero");
    closePicker(value); button(render(value)).props.onClick();
    await vi.waitFor(() => expect(harness.download).toHaveBeenCalledOnce());
    pdfButton(render(value)).props.onClick(); await vi.waitFor(() => expect(harness.downloadPdf).toHaveBeenCalledOnce());
    const exported = harness.create.mock.calls[0][0];
    expect(exported.rows.map((row: { id: string; rank: number }) => [row.id, row.rank])).toEqual([["b", 1], ["c", 1], ["zero", 3]]);
    expect(harness.pdf.mock.calls[0][0]).toEqual(exported);
    expect(harness.ranking).toEqual(original); expect(value).toEqual(inputs);
  });
  it("同名・同額・同順位でも識別IDを表示し一人だけを除外できる", () => {
    setup(); harness.ranking.rows[1] = { ...harness.ranking.rows[0], id: "b" };
    const value = props(); openPicker(value);
    const tree = render(value); expect(text(tree)).toContain("識別ID: a"); expect(text(tree)).toContain("識別ID: b");
    checkbox(tree, "b").props.onChange();
    expect(checkbox(render(value), "a").props.checked).toBe(false); expect(checkbox(render(value), "b").props.checked).toBe(true);
  });
  it("全員除外では両形式の出力を止め、解除操作は残す", async () => {
    const value = props(); openPicker(value); checkbox(render(value), "cast").props.onChange(); closePicker(value);
    const tree = render(value); expect(button(tree).props.disabled).toBe(true); expect(pdfButton(tree).props.disabled).toBe(true);
    expect(pickerButton(tree).props.disabled).toBe(false); expect(text(tree)).toContain("出力するキャストがいません");
    button(tree).props.onClick(); pdfButton(tree).props.onClick(); expect(harness.create).not.toHaveBeenCalled(); expect(harness.pdf).not.toHaveBeenCalled();
    openPicker(value); button(render(value), "除外をすべて解除").props.onClick();
    expect(checkbox(render(value), "cast").props.checked).toBe(false); closePicker(value);
    expect(button(render(value)).props.disabled).toBe(false);
  });
  it("検索で非表示になったキャストの除外を失わず、選択だけを画面内に保持する", () => {
    setup(); const value = props(); openPicker(value); checkbox(render(value), "a").props.onChange();
    const search = elements(render(value)).find((row) => row.type === "input" && row.props.type === "search")!;
    search.props.onChange({ target: { value: "三人目" } });
    expect(elements(render(value)).filter((row) => row.props.type === "checkbox")).toHaveLength(1);
    expect(checkbox(render(value), "c").props.checked).toBe(false);
    closePicker(value); openPicker(value); expect(checkbox(render(value), "a").props.checked).toBe(true);
  });
  it("月変更の最初の描画で除外を解除し、元の月へ戻っても復元しない", async () => {
    setup(); const value = props(); openPicker(value); checkbox(render(value), "a").props.onChange();
    const next = { ...value, month: "2026-10" };
    expect(text(render(next))).toContain("除外 0名");
    expect(elements(render(next)).some((row) => row.props.type === "checkbox")).toBe(false);
    render(value); openPicker(value); expect(checkbox(render(value), "a").props.checked).toBe(false); closePicker(value);
    button(render(value)).props.onClick(); await vi.waitFor(() => expect(harness.download).toHaveBeenCalledOnce());
    expect(harness.create.mock.calls[0][0].rows).toHaveLength(4);
  });
  it("再読込相当の再マウントで除外を引き継がない", () => {
    const value = props(); openPicker(value); checkbox(render(value), "cast").props.onChange();
    harness.cleanups.forEach((cleanup) => cleanup()); harness.values = []; harness.cursor = 0; harness.cleanups = [];
    openPicker(value); expect(checkbox(render(value), "cast").props.checked).toBe(false);
  });
  it.each(["xlsx", "pdf"] as const)("%s生成中は両方の生成・選択変更を重複実行しない", async (format) => {
    const value = props(), pending = deferred<any>(); openPicker(value);
    const before = render(value), staleCheckbox = checkbox(before, "cast");
    if (format === "xlsx") harness.create.mockReturnValueOnce(pending.promise); else harness.pdf.mockReturnValueOnce(pending.promise);
    (format === "xlsx" ? button(before) : pdfButton(before)).props.onClick();
    await vi.waitFor(() => expect(format === "xlsx" ? harness.create : harness.pdf).toHaveBeenCalledOnce());
    const busy = render(value); expect(button(busy).props.disabled).toBe(true); expect(pdfButton(busy).props.disabled).toBe(true); expect(pickerButton(busy).props.disabled).toBe(true);
    button(busy).props.onClick(); pdfButton(busy).props.onClick(); staleCheckbox.props.onChange();
    expect(checkbox(render(value), "cast").props.checked).toBe(false);
    pending.resolve(format === "xlsx" ? book() : new Uint8Array([4, 5, 6]));
    await vi.waitFor(() => expect(format === "xlsx" ? harness.download : harness.downloadPdf).toHaveBeenCalledOnce());
    expect(format === "xlsx" ? harness.pdf : harness.create).not.toHaveBeenCalled();
  });
  it.each(["month", "results", "roster", "disabledReason"] as const)("PDF生成中の%s変更は完了したファイルも保存しない", async (field) => {
    const value = props(), pending = deferred<Uint8Array>(); harness.pdf.mockReturnValueOnce(pending.promise);
    pdfButton(render(value)).props.onClick(); await vi.waitFor(() => expect(harness.pdf).toHaveBeenCalledOnce());
    const latest = { ...value };
    if (field === "month") latest.month = "2026-10";
    if (field === "results") latest.results = { castRewards: [], castSalesReports: [] };
    if (field === "roster") latest.roster = { ...value.roster } as never;
    if (field === "disabledReason") latest.disabledReason = "保存中です。";
    render(latest);
    expect(() => harness.pdf.mock.calls[0][2]()).toThrow("出力中に対象月");
    pending.resolve(new Uint8Array([1])); await vi.waitFor(() => { render(latest); expect(harness.busy).toHaveBeenLastCalledWith("accounting.export.castSalesRanking", false); });
    expect(harness.downloadPdf).not.toHaveBeenCalled();
  });
  it("PDF生成中のアンマウントは完了通知も保存も行わない", async () => {
    const value = props(), pending = deferred<Uint8Array>(); harness.pdf.mockReturnValueOnce(pending.promise);
    pdfButton(render(value)).props.onClick(); await vi.waitFor(() => expect(harness.pdf).toHaveBeenCalledOnce());
    harness.cleanups.forEach((cleanup) => cleanup()); expect(() => harness.pdf.mock.calls[0][2]()).toThrow("画面を閉じた");
    pending.resolve(new Uint8Array([1])); await new Promise((resolve) => setTimeout(resolve, 0));
    expect(harness.downloadPdf).not.toHaveBeenCalled(); expect(notice(render(value))).toBeUndefined();
  });
  it("除外変更直前の古い出力イベントでは変更前の名簿を保存しない", () => {
    setup(); const value = props(); openPicker(value);
    const tree = render(value), oldXlsx = button(tree).props.onClick, oldPdf = pdfButton(tree).props.onClick;
    checkbox(tree, "a").props.onChange(); oldXlsx(); oldPdf();
    expect(harness.create).not.toHaveBeenCalled(); expect(harness.pdf).not.toHaveBeenCalled();
  });
  it.each(["pdf", "downloadPdf"] as const)("PDFの%s失敗時に選択を保持して再試行できる", async (stage) => {
    setup(); const value = props(); openPicker(value); checkbox(render(value), "a").props.onChange(); closePicker(value);
    if (stage === "pdf") harness.pdf.mockRejectedValueOnce(new Error("PDF保存失敗")); else harness.downloadPdf.mockImplementationOnce(() => { throw new Error("PDF保存失敗"); });
    pdfButton(render(value)).props.onClick(); await vi.waitFor(() => expect(notice(render(value))).toContain("PDF保存失敗"));
    expect(pdfButton(render(value)).props.disabled).toBe(false); openPicker(value); expect(checkbox(render(value), "a").props.checked).toBe(true); closePicker(value);
    const before = harness.downloadPdf.mock.calls.length; pdfButton(render(value)).props.onClick();
    await vi.waitFor(() => expect(harness.downloadPdf).toHaveBeenCalledTimes(before + 1));
    expect(harness.pdf.mock.lastCall?.[0].rows).toHaveLength(3);
  });
});

describe("キャスト売上順位表の非同期出力", () => {
  it("売上0円の在籍者も出力し、XLSX生成処理には確定区分の説明を渡さない", async () => {
    const value = props();
    button(render(value)).props.onClick();
    await vi.waitFor(() => expect(harness.download).toHaveBeenCalledOnce());
    expect(harness.build).toHaveBeenCalledWith(value.results, value.month, value.roster);
    expect(harness.create).toHaveBeenCalledWith(harness.ranking, value.month);
    expect(harness.download).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]), "GENESIS売上順位表_2026-09.xlsx");
    expect(notice(render(value))).toBe("2026-09の売上順位表を1名分出力しました。");
  });

  it("対象・原価控除前の計算式・同順位の扱いを説明する", () => {
    const content = text(render(props()));
    expect(content).toContain("本指名売上＋場内延長売上＋追加売上（酒代原価控除前）");
    expect(content).toContain("1位・1位・3位");
    expect(content).toContain("出勤0回・売上0円");
    expect(content).toContain("退店キャストも対象月に在籍していれば売上0円で掲載");
    expect(content).toContain("体入のみのキャストは含めません");
  });

  it("旧確定月の名簿未保存を警告し、保存済み出勤者の出力は許可する", async () => {
    const value = { ...props(), roster: undefined, sourceLabel: "確定済み" };
    harness.ranking.rosterMissing = true;
    const tree = render(value);
    expect(text(tree)).toContain("出勤0回の在籍者名簿は未保存です。保存済みの出勤者のみを出力します。");
    expect(button(tree).props.disabled).toBe(false);
    button(tree).props.onClick();
    await vi.waitFor(() => expect(harness.download).toHaveBeenCalledOnce());
    expect(harness.create).toHaveBeenCalledWith(harness.ranking, "2026-09");
  });

  it("名簿が保存されている場合は旧確定月の警告を出さない", () => {
    expect(text(render(props()))).not.toContain("在籍者名簿は未保存");
  });

  it("未保存・処理中等の停止理由がある場合は計算と出力を実行しない", () => {
    const tree = render({ ...props(), disabledReason: "未保存の経理入力を保存してください。" });
    expect(button(tree).props.disabled).toBe(true);
    expect(text(tree)).toContain("未保存の経理入力を保存してください。");
    button(tree).props.onClick();
    expect(harness.build).not.toHaveBeenCalled();
    expect(harness.create).not.toHaveBeenCalled();
  });

  it("月次データ未読込ならゼロ売上と誤認せず出力を止める", () => {
    const tree = render({ ...props(), results: undefined });
    expect(button(tree).props.disabled).toBe(true);
    expect(text(tree)).toContain("出力する月次データを読み込めません。");
    expect(harness.build).not.toHaveBeenCalled();
  });

  it("在籍対象者が0名なら空の順位表を出力しない", () => {
    harness.ranking.rows = [];
    const tree = render(props());
    expect(button(tree).props.disabled).toBe(true);
    expect(text(tree)).toContain("売上順位表に出力する在籍キャストがいません。");
    button(tree).props.onClick();
    expect(harness.create).not.toHaveBeenCalled();
  });

  it("不正な売上・名簿は計算側の具体的な理由を表示して出力を止める", () => {
    harness.build.mockImplementation(() => { throw new Error("対象月と在籍者名簿の月が一致しません。"); });
    const tree = render(props());
    expect(button(tree).props.disabled).toBe(true);
    expect(text(tree)).toContain("対象月と在籍者名簿の月が一致しません。");
  });

  it("同時クリックは1回だけ実行し、生成中はボタンと更新待機を処理中にする", async () => {
    const value = props(); const pending = deferred<ReturnType<typeof book>>();
    harness.create.mockReturnValueOnce(pending.promise);
    const start = button(render(value)).props.onClick;
    start(); start();
    await vi.waitFor(() => expect(harness.create).toHaveBeenCalledOnce());
    const busyTree = render(value);
    expect(button(busyTree).props.disabled).toBe(true);
    expect(button(busyTree).props.children).toBe("売上順位表出力中…");
    expect(harness.busy).toHaveBeenLastCalledWith("accounting.export.castSalesRanking", true);
    pending.resolve(book());
    await vi.waitFor(() => expect(harness.download).toHaveBeenCalledOnce());
    expect(button(render(value)).props.disabled).toBe(false);
    expect(harness.busy).toHaveBeenLastCalledWith("accounting.export.castSalesRanking", false);
  });

  it.each(["month", "results", "roster", "sourceLabel", "disabledReason"] as const)("生成中に%sが変われば旧データをダウンロードしない", async (field) => {
    const value = props(); const pending = deferred<ReturnType<typeof book>>();
    harness.create.mockReturnValueOnce(pending.promise);
    button(render(value)).props.onClick();
    await vi.waitFor(() => expect(harness.create).toHaveBeenCalledOnce());
    const latest: Props = { ...value };
    if (field === "month") latest.month = "2026-10";
    if (field === "results") latest.results = { castRewards: [], castSalesReports: [] };
    if (field === "roster") latest.roster = { ...value.roster } as never;
    if (field === "sourceLabel") latest.sourceLabel = "確定済み";
    if (field === "disabledReason") latest.disabledReason = "入力内容を保存してください。";
    render(latest);
    pending.resolve(book());
    await vi.waitFor(() => expect(button(render(latest)).props.children).toBe("売上順位表をXLSX出力"));
    expect(harness.serialize).not.toHaveBeenCalled();
    expect(harness.download).not.toHaveBeenCalled();
    if (field === "month") expect(notice(render(latest))).toBeUndefined();
    else expect(notice(render(latest))).toContain("出力中に対象月・売上データまたは名簿が更新");
  });

  it("月を変更後に元の月へ戻っても処理中だった古い出力は取り消す", async () => {
    const value = props(); const pending = deferred<ArrayBuffer>();
    harness.serialize.mockReturnValueOnce(pending.promise);
    button(render(value)).props.onClick();
    await vi.waitFor(() => expect(harness.serialize).toHaveBeenCalledOnce());
    render({ ...value, month: "2026-10" }); render(value);
    pending.resolve(new ArrayBuffer(1));
    await vi.waitFor(() => expect(notice(render(value))).toContain("出力中に対象月・売上データまたは名簿が更新"));
    expect(harness.download).not.toHaveBeenCalled();
  });

  it("ファイル生成後のシリアライズ中の更新も検出する", async () => {
    const value = props(); const pending = deferred<ArrayBuffer>();
    harness.serialize.mockReturnValueOnce(pending.promise);
    button(render(value)).props.onClick();
    await vi.waitFor(() => expect(harness.serialize).toHaveBeenCalledOnce());
    const latest = { ...value, results: { castSalesReports: [], castRewards: [] } };
    render(latest); pending.resolve(new ArrayBuffer(1));
    await vi.waitFor(() => expect(notice(render(latest))).toContain("出力中に対象月・売上データまたは名簿が更新"));
    expect(harness.download).not.toHaveBeenCalled();
  });

  it.each(["create", "serialize"] as const)("%s中のアンマウントではダウンロード・完了通知を出さない", async (stage) => {
    const value = props(); const pending = deferred<any>();
    harness[stage].mockReturnValueOnce(pending.promise);
    button(render(value)).props.onClick();
    await vi.waitFor(() => expect(harness[stage]).toHaveBeenCalledOnce());
    harness.cleanups.forEach((cleanup) => cleanup());
    pending.resolve(stage === "create" ? book() : new ArrayBuffer(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(harness.download).not.toHaveBeenCalled();
    expect(notice(render(value))).toBeUndefined();
  });

  it.each(["create", "serialize", "download"] as const)("%s失敗後は理由を表示し、再試行できる", async (stage) => {
    const value = props();
    if (stage === "download") harness.download.mockImplementationOnce(() => { throw new Error("保存できません"); });
    else harness[stage].mockRejectedValueOnce(new Error("保存できません"));
    button(render(value)).props.onClick();
    await vi.waitFor(() => expect(notice(render(value))).toContain("保存できません"));
    expect(button(render(value)).props.disabled).toBe(false);
    const beforeRetry = harness.download.mock.calls.length;
    button(render(value)).props.onClick();
    await vi.waitFor(() => expect(harness.download).toHaveBeenCalledTimes(beforeRetry + 1));
    expect(notice(render(value))).toContain("1名分出力しました");
  });
});
