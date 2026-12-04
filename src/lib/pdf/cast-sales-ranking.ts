"use client";

import { PDFDocument, PageSizes } from "pdf-lib";
import type { CastSalesRanking, CastSalesRankingRow } from "@/domain/cast-sales-ranking";

const [pageWidth, pageHeight] = PageSizes.A4;
const scale = 300 / 72;
const margin = 20;
const tableTop = 86;
const headerHeight = 32;
const bodyTop = tableTop + headerHeight;
const bodyBottom = pageHeight - 48;
const rowHeight = 32;
const padding = 5;
const fontSize = 8.2;
const lineHeight = 11.5;
const fontFamily = '"Yu Gothic", "游ゴシック", "Hiragino Kaku Gothic ProN", Meiryo, sans-serif';
const columnWeights = [6, 14, 14, 14, 14, 15, 8, 8, 7, 10];
const widths = columnWeights.map((weight) => (pageWidth - margin * 2) * weight / 110);
const headings = ["順位", "名前", "本指名売上", "場内延長売上", "追加売上", "合計金額", "本指名\n本数", "場内指名\n本数", "同伴\n本数", "勤務時間"];
const valueKeys = ["honShimeiSales", "jonaiExtensionSales", "additionalSales", "totalSales", "honShimeiCount", "banaiShimeiCount", "dohanCount", "hours"] as const;
const textColor = "#223C49";

type Measure = (text: string, bold: boolean) => number;
export type RankingPdfRow = { sourceIndex: number; top: number; height: number; cells: string[][] };
export type RankingPdfPage = { rows: RankingPdfRow[] };

function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** 保存値の十進表記を展開する。表示桁数による四捨五入や指数表記は行わない。 */
export function rankingPdfNumber(value: number): string {
  requireValue(Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER, "売上順位表の数値を確認してください。");
  const [mantissa, exponent] = String(value).split("e");
  let decimal = mantissa;
  if (exponent !== undefined) {
    const [integer, fraction = ""] = mantissa.split(".");
    const digits = integer + fraction;
    const position = integer.length + Number(exponent);
    decimal = position <= 0 ? "0." + "0".repeat(-position) + digits
      : position >= digits.length ? digits + "0".repeat(position - digits.length)
      : digits.slice(0, position) + "." + digits.slice(position);
  }
  const [integer, fraction] = decimal.split(".");
  return integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (fraction === undefined ? "" : "." + fraction);
}

function rowValues(row: CastSalesRankingRow): string[] {
  return [String(row.rank), row.name, ...valueKeys.map((key) => rankingPdfNumber(row[key]))];
}

function wrapText(text: string, width: number, bold: boolean, measure: Measure): string[] {
  const lines: string[] = [];
  const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("ja", { granularity: "grapheme" }) : undefined;
  for (const paragraph of text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n")) {
    let line = "";
    const characters = segmenter ? Array.from(segmenter.segment(paragraph), (entry) => entry.segment) : Array.from(paragraph);
    for (const character of characters) {
      const characterWidth = measure(character, bold);
      requireValue(Number.isFinite(characterWidth) && characterWidth >= 0 && characterWidth <= width,
        "売上順位表の文字を用紙内に配置できません。キャスト名を確認してください。");
      const nextWidth = measure(line + character, bold);
      requireValue(Number.isFinite(nextWidth) && nextWidth >= 0, "PDFの文字幅を確認できませんでした。");
      if (line && nextWidth > width) { lines.push(line); line = character; }
      else line += character;
    }
    lines.push(line);
  }
  return lines;
}

/** 20名を目安に、実際の行高でも改頁する。極端に長い行は内容を省略せず次頁へ続ける。 */
export function planCastSalesRankingPdf(ranking: CastSalesRanking, measure: Measure): RankingPdfPage[] {
  requireValue(ranking && Array.isArray(ranking.rows) && ranking.rows.length > 0, "売上順位表に出力する在籍キャストがありません。");
  const ids = new Set<string>();
  const pages: RankingPdfPage[] = [];
  let current: RankingPdfPage = { rows: [] };
  let top = bodyTop;
  const nextPage = () => { current = { rows: [] }; pages.push(current); top = bodyTop; };
  nextPage();
  ranking.rows.forEach((row, sourceIndex) => {
    requireValue(row && typeof row.id === "string" && row.id.trim() && !ids.has(row.id)
      && typeof row.name === "string" && row.name.trim() && Number.isSafeInteger(row.rank) && row.rank > 0,
    "売上順位表の順位・キャスト情報を確認してください。");
    ids.add(row.id);
    const cells = rowValues(row).map((value, col) => wrapText(value, widths[col] - padding * 2, col === 0 || col === 1 || col === 5, measure));
    const count = Math.max(...cells.map((cell) => cell.length));
    let offset = 0;
    while (offset < count) {
      const remainingHeight = Math.max(rowHeight, (count - offset) * lineHeight + padding * 2);
      if (current.rows.length >= 20 || bodyBottom - top < rowHeight
        || (current.rows.length > 0 && remainingHeight > bodyBottom - top && remainingHeight <= bodyBottom - bodyTop)) nextPage();
      const capacity = Math.max(1, Math.floor((bodyBottom - top - padding * 2) / lineHeight));
      const take = Math.min(count - offset, capacity);
      const height = Math.max(rowHeight, take * lineHeight + padding * 2);
      current.rows.push({ sourceIndex, top, height, cells: cells.map((cell) => cell.slice(offset, offset + take)) });
      top += height;
      offset += take;
      if (offset < count) nextPage();
    }
  });
  return pages;
}

function font(size: number, bold = false) { return `${bold ? "700" : "400"} ${size}px ${fontFamily}`; }

function drawPage(context: CanvasRenderingContext2D, plan: RankingPdfPage, ranking: CastSalesRanking, month: string, index: number, count: number) {
  context.fillStyle = "#FFFFFF";
  context.fillRect(0, 0, pageWidth, pageHeight);
  context.textBaseline = "middle";
  context.fillStyle = textColor;
  context.font = font(17, true);
  context.textAlign = "left";
  const [year, selectedMonth] = month.split("-").map(Number);
  context.fillText(`${year}年${selectedMonth}月 売上順位表`, margin, 39);
  context.fillStyle = "#99743D";
  context.font = font(9, true);
  context.textAlign = "right";
  context.fillText("CLUB GENESIS", pageWidth - margin, 39);
  context.fillStyle = textColor;
  context.fillRect(margin, 62, pageWidth - margin * 2, 1.5);
  context.fillRect(margin, tableTop, pageWidth - margin * 2, headerHeight);
  let left = margin;
  context.fillStyle = "#FFFFFF";
  context.font = font(7.7, true);
  context.textAlign = "center";
  headings.forEach((heading, col) => {
    const lines = heading.split("\n");
    lines.forEach((line, lineIndex) => context.fillText(line, left + widths[col] / 2,
      tableTop + headerHeight / 2 + (lineIndex - (lines.length - 1) / 2) * 10.5));
    left += widths[col];
  });
  for (const row of plan.rows) {
    const rank = ranking.rows[row.sourceIndex].rank;
    context.fillStyle = rank === 1 ? "#F7EDD7" : rank === 2 ? "#EBF0F3" : rank === 3 ? "#F2EAE3"
      : row.sourceIndex % 2 ? "#F5F7F8" : "#FFFFFF";
    context.fillRect(margin, row.top, pageWidth - margin * 2, row.height);
    context.strokeStyle = "#DCE3E6";
    context.lineWidth = 0.5;
    context.beginPath(); context.moveTo(margin, row.top + row.height); context.lineTo(pageWidth - margin, row.top + row.height); context.stroke();
    left = margin;
    context.fillStyle = textColor;
    row.cells.forEach((lines, col) => {
      context.font = font(fontSize, col === 0 || col === 1 || col === 5);
      context.textAlign = col === 1 ? "left" : col >= 2 && col <= 5 ? "right" : "center";
      const x = col === 1 ? left + padding : col >= 2 && col <= 5 ? left + widths[col] - padding : left + widths[col] / 2;
      lines.forEach((line, lineIndex) => context.fillText(line, x,
        row.top + (row.height - lines.length * lineHeight) / 2 + (lineIndex + 0.5) * lineHeight));
      left += widths[col];
    });
  }
  context.fillStyle = "#647681";
  context.font = font(7.5);
  context.textAlign = "left";
  context.fillText("CLUB GENESIS", margin, pageHeight - 22);
  context.textAlign = "center";
  context.fillText("売上順位表", pageWidth / 2, pageHeight - 22);
  context.textAlign = "right";
  context.fillText(`${index + 1} / ${count}`, pageWidth - margin, pageHeight - 22);
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); })])
    .finally(() => clearTimeout(timer));
}

function pngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return withTimeout(new Promise<Blob>((resolve, reject) => {
    try { canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("PDF用の画像を作成できませんでした。")), "image/png"); }
    catch { reject(new Error("PDF用の画像を作成できませんでした。")); }
  }), 20_000, "PDF用の画像作成が完了しませんでした。再度お試しください。");
}

/** 端末の日本語フォントで300dpi描画する。フォントファイル・売上情報は外部へ送信しない。 */
export async function createCastSalesRankingPdf(ranking: CastSalesRanking, month: string, ensureCurrent: () => void = () => {}): Promise<Uint8Array> {
  requireValue(/^\d{4}-(0[1-9]|1[0-2])$/.test(month), "対象月が正しくありません。");
  requireValue(typeof document !== "undefined", "PDF出力はブラウザーから行ってください。");
  ensureCurrent();
  let canvas: HTMLCanvasElement | undefined;
  try {
    if (document.fonts?.ready) {
      await withTimeout(Promise.resolve(document.fonts.ready), 15_000, "PDF用の文字の準備が完了しませんでした。再度お試しください。");
      ensureCurrent();
    }
    canvas = document.createElement("canvas");
    canvas.width = Math.ceil(pageWidth * scale);
    canvas.height = Math.ceil(pageHeight * scale);
    const context = canvas.getContext("2d", { alpha: false });
    requireValue(context, "PDFの描画を開始できませんでした。ブラウザーを更新して再度お試しください。");
    context.scale(scale, scale);
    const pages = planCastSalesRankingPdf(ranking, (text, bold) => { context.font = font(fontSize, bold); return context.measureText(text).width; });
    ensureCurrent();
    const pdf = await PDFDocument.create();
    ensureCurrent();
    const [year, selectedMonth] = month.split("-").map(Number);
    pdf.setTitle(`${year}年${selectedMonth}月 売上順位表`);
    pdf.setCreator("GMS");
    pdf.setProducer("GMS");
    for (const [index, plan] of pages.entries()) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      ensureCurrent();
      drawPage(context, plan, ranking, month, index, pages.length);
      const blob = await pngBlob(canvas);
      ensureCurrent();
      const bytes = await blob.arrayBuffer();
      ensureCurrent();
      const image = await pdf.embedPng(bytes);
      ensureCurrent();
      pdf.addPage(PageSizes.A4).drawImage(image, { x: 0, y: 0, width: pageWidth, height: pageHeight });
      // 非圧縮の頁画像を最終saveまで積み上げず、各頁の描画後にPDFへ埋め込む。
      await image.embed();
      ensureCurrent();
    }
    const bytes = await pdf.save();
    ensureCurrent();
    return bytes;
  } finally {
    if (canvas) { canvas.width = 0; canvas.height = 0; }
  }
}
