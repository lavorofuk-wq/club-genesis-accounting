import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PDFDocument, PDFImage, PageSizes } from "pdf-lib";
import type { CastSalesRanking } from "@/domain/cast-sales-ranking";
import { createCastSalesRankingPdf, planCastSalesRankingPdf, rankingPdfNumber } from "./cast-sales-ranking";

function input(count = 1): CastSalesRanking {
  return { rosterMissing: false, rows: Array.from({ length: count }, (_, index) => ({
    id: `cast-${index}`, name: `花子${index + 1}`, rank: index + 1,
    honShimeiSales: 300000, jonaiExtensionSales: 40000, additionalSales: 90000, totalSales: 430000,
    honShimeiCount: 3, banaiShimeiCount: 2, dohanCount: 1, hours: 48.25,
  })) };
}
const measure = (text: string) => Array.from(text).length * 4.2;
const png = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1X8AAAAASUVORK5CYII=", "base64"));

describe("売上順位表PDFの改頁と保存値", () => {
  it.each([1, 20, 21, 40, 41])("%i名を20名単位で改頁し、元データを変更しない", (count) => {
    const ranking = input(count), before = structuredClone(ranking);
    const pages = planCastSalesRankingPdf(ranking, measure);
    expect(pages).toHaveLength(Math.ceil(count / 20));
    expect(pages.flatMap((page) => page.rows.map((row) => row.sourceIndex))).toEqual(Array.from({ length: count }, (_, index) => index));
    expect(pages.flatMap((page) => page.rows.map((row) => row.cells[1].join("")))).toEqual(ranking.rows.map((row) => row.name));
    for (const page of pages) for (const row of page.rows) expect(row.top + row.height).toBeLessThanOrEqual(PageSizes.A4[1] - 48);
    expect(ranking).toEqual(before);
  });

  it("長い名前・大きい金額を省略せず折り返し、実際の行高に応じて早めに改頁する", () => {
    const ranking = input(20);
    ranking.rows.forEach((row, index) => { row.name = `${index + 1}・非常に長いキャスト名を省略せずに表示する`.repeat(4); });
    ranking.rows[0].honShimeiSales = 9007199254740991;
    const pages = planCastSalesRankingPdf(ranking, measure);
    expect(pages.length).toBeGreaterThan(1);
    const rows = pages.flatMap((page) => page.rows);
    expect(rows).toHaveLength(20);
    expect(rows.map((row) => row.cells[1].join(""))).toEqual(ranking.rows.map((row) => row.name));
    expect(rows[0].cells[2].join("")).toBe("9,007,199,254,740,991");
    for (const row of rows) expect(row.height).toBeGreaterThan(32);
  });

  it("1頁に収まらない名前でも行を継続し、文字と後続キャストを失わない", () => {
    const ranking = input(2);
    ranking.rows[0].name = "長い名前をすべて残す".repeat(400);
    const pages = planCastSalesRankingPdf(ranking, measure);
    expect(pages.length).toBeGreaterThan(2);
    const fragments = pages.flatMap((page) => page.rows);
    expect(fragments.filter((row) => row.sourceIndex === 0).flatMap((row) => row.cells[1]).join("")).toBe(ranking.rows[0].name);
    expect(fragments.filter((row) => row.sourceIndex === 0).flatMap((row) => row.cells[2]).join("")).toBe("300,000");
    expect(fragments.at(-1)!.cells[1].join("")).toBe(ranking.rows[1].name);
    for (const fragment of fragments) expect(fragment.top + fragment.height).toBeLessThanOrEqual(PageSizes.A4[1] - 48);
    expect(pages.every((page) => page.rows.length > 0)).toBe(true);
  });

  it.each([
    [0, "0"], [191.34, "191.34"], [48.25, "48.25"], [0.0000001, "0.0000001"],
    [1e-24, "0.000000000000000000000001"], [1.0000000000000002, "1.0000000000000002"],
    [9007199254740991, "9,007,199,254,740,991"],
  ])("保存数値 %s を表示桁で丸めない", (value, expected) => {
    expect(rankingPdfNumber(value as number)).toBe(expected);
  });

  it("同順位・同名でも行の識別と金額を変えない", () => {
    const ranking = input(3);
    ranking.rows[1].rank = 1; ranking.rows[1].name = ranking.rows[0].name;
    const rows = planCastSalesRankingPdf(ranking, measure)[0].rows;
    expect(rows.map((row) => row.cells[0].join(""))).toEqual(["1", "1", "3"]);
    expect(rows.map((row) => row.sourceIndex)).toEqual([0, 1, 2]);
  });

  it("空名簿・不正値・重複ID・計測失敗はファイル生成前に拒否する", () => {
    expect(() => planCastSalesRankingPdf(input(0), measure)).toThrow("在籍キャストがありません");
    for (const value of [-1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      const ranking = input(); ranking.rows[0].totalSales = value;
      expect(() => planCastSalesRankingPdf(ranking, measure)).toThrow("数値");
    }
    const duplicate = input(2); duplicate.rows[1].id = duplicate.rows[0].id;
    expect(() => planCastSalesRankingPdf(duplicate, measure)).toThrow("キャスト情報");
    expect(() => planCastSalesRankingPdf(input(), () => Infinity)).toThrow();
    expect(() => planCastSalesRankingPdf(input(), () => 1000)).toThrow();
  });
});

describe("売上順位表PDFの生成と停止処理", () => {
  let context: Record<string, any>;
  let canvas: HTMLCanvasElement;
  let dimensions: { width: number[]; height: number[] };
  beforeEach(() => {
    dimensions = { width: [], height: [] };
    context = { scale: vi.fn(), fillRect: vi.fn(), fillText: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(),
      measureText: vi.fn((text: string) => ({ width: measure(text) })) };
    const mock = { getContext: vi.fn(() => context), toBlob: vi.fn((callback: BlobCallback) => callback(new Blob([png], { type: "image/png" }))) };
    Object.defineProperties(mock, {
      width: { set: (value: number) => dimensions.width.push(value), get: () => dimensions.width.at(-1) },
      height: { set: (value: number) => dimensions.height.push(value), get: () => dimensions.height.at(-1) },
    });
    canvas = mock as unknown as HTMLCanvasElement;
    vi.stubGlobal("document", { fonts: { ready: Promise.resolve({}) }, createElement: vi.fn(() => canvas) });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it("実PDFとして再読込でき、A4縦・日本語見出し・20名改頁・頁番号を設定する", async () => {
    const ranking = input(21), before = structuredClone(ranking), check = vi.fn();
    const bytes = await createCastSalesRankingPdf(ranking, "2026-09", check);
    expect(new TextDecoder().decode(bytes.slice(0, 8))).toContain("%PDF-");
    const restored = await PDFDocument.load(bytes);
    expect(restored.getPageCount()).toBe(2);
    expect(restored.getTitle()).toBe("2026年9月 売上順位表");
    for (const page of restored.getPages()) {
      expect(page.getWidth()).toBeCloseTo(PageSizes.A4[0]);
      expect(page.getHeight()).toBeCloseTo(PageSizes.A4[1]);
    }
    const texts = context.fillText.mock.calls.map(([text]: [string]) => text);
    expect(texts.filter((text: string) => text === "2026年9月 売上順位表")).toHaveLength(2);
    expect(texts).toContain("1 / 2"); expect(texts).toContain("2 / 2"); expect(texts).toContain("花子21");
    expect(texts).not.toContain("未確定"); expect(texts).not.toContain("保存済みの出勤者のみ");
    expect(dimensions.width).toEqual([Math.ceil(PageSizes.A4[0] * 300 / 72), 0]);
    expect(dimensions.height).toEqual([Math.ceil(PageSizes.A4[1] * 300 / 72), 0]);
    expect(document.createElement).toHaveBeenCalledTimes(1);
    expect(check.mock.calls.length).toBeGreaterThan(10);
    expect(ranking).toEqual(before);
  });

  it("同じ順位は同じ背景色にし、説明文・警告を描かない", async () => {
    const ranking = input(3); ranking.rosterMissing = true; ranking.rows[1].rank = 1;
    const fills: string[] = [];
    context.fillRect.mockImplementation((_x: number, _y: number, _width: number, height: number) => { if (height === 32) fills.push(context.fillStyle); });
    await createCastSalesRankingPdf(ranking, "2026-09");
    expect(fills.slice(1)).toEqual(["#F7EDD7", "#F7EDD7", "#F2EAE3"]);
    expect(context.fillText.mock.calls.flat().join(" ")).not.toMatch(/未保存|承認済み|警告|除外|説明|原価控除前/);
  });

  it("次頁の描画前に前頁画像を埋め込み、非圧縮画像を全頁分保持しない", async () => {
    const order: string[] = [];
    const embed = PDFImage.prototype.embed;
    vi.spyOn(PDFImage.prototype, "embed").mockImplementation(function (this: PDFImage) { order.push("embed"); return embed.call(this); });
    vi.mocked(canvas.toBlob).mockImplementation((callback) => { order.push("raster"); callback(new Blob([png], { type: "image/png" })); });
    await createCastSalesRankingPdf(input(21), "2026-09");
    expect(order.slice(0, 4)).toEqual(["raster", "embed", "raster", "embed"]);
  });

  it("生成中の元データ更新を検知したら以後の頁を作らず、Canvasを解放する", async () => {
    let cancelled = false;
    vi.mocked(canvas.toBlob).mockImplementation((callback) => { cancelled = true; callback(new Blob([png], { type: "image/png" })); });
    await expect(createCastSalesRankingPdf(input(21), "2026-09", () => { if (cancelled) throw new Error("対象月が変わりました"); })).rejects.toThrow("対象月が変わりました");
    expect(canvas.toBlob).toHaveBeenCalledTimes(1);
    expect(canvas.width).toBe(0); expect(canvas.height).toBe(0);
  });

  it("不正月・ブラウザー外・出力前の中止を拒否する", async () => {
    await expect(createCastSalesRankingPdf(input(), "2026-13")).rejects.toThrow("対象月");
    await expect(createCastSalesRankingPdf(input(), "2026-09", () => { throw new Error("画面を閉じました"); })).rejects.toThrow("画面を閉じました");
    expect(document.createElement).not.toHaveBeenCalled();
    vi.stubGlobal("document", undefined);
    await expect(createCastSalesRankingPdf(input(), "2026-09")).rejects.toThrow("ブラウザー");
  });

  it("描画コンテキストが使えない場合は明示エラーにし、メモリーを解放する", async () => {
    vi.mocked(canvas.getContext).mockReturnValue(null);
    await expect(createCastSalesRankingPdf(input(), "2026-09")).rejects.toThrow("描画を開始できません");
    expect(canvas.width).toBe(0); expect(canvas.height).toBe(0);
  });

  it.each(["null", "throw"])("PNG出力の%s失敗で空PDFを返さない", async (mode) => {
    vi.mocked(canvas.toBlob).mockImplementation((callback) => { if (mode === "throw") throw new Error("failed"); callback(null); });
    await expect(createCastSalesRankingPdf(input(), "2026-09")).rejects.toThrow("画像を作成できません");
    expect(canvas.width).toBe(0); expect(canvas.height).toBe(0);
  });

  it("フォント準備の待機を15秒で止め、描画を開始しない", async () => {
    vi.useFakeTimers();
    Object.assign(document, { fonts: { ready: new Promise(() => {}) } });
    const result = expect(createCastSalesRankingPdf(input(), "2026-09")).rejects.toThrow("文字の準備が完了しません");
    await vi.advanceTimersByTimeAsync(15000);
    await result;
    expect(document.createElement).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("PNG作成の応答がない場合も待機を止め、Canvasを解放する", async () => {
    vi.useFakeTimers(); vi.mocked(canvas.toBlob).mockImplementation(() => {});
    const result = expect(createCastSalesRankingPdf(input(), "2026-09")).rejects.toThrow("画像作成が完了しません");
    await vi.advanceTimersByTimeAsync(20001);
    await result;
    expect(canvas.width).toBe(0); expect(canvas.height).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
