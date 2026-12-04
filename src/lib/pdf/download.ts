"use client";

/** PDF専用のMIMEで保存し、ダウンロード開始前にBlob URLを破棄しない。 */
export function downloadRankingPdf(bytes: Uint8Array, filename: string) {
  const blob = new Blob([new Uint8Array(bytes)], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  try { anchor.click(); }
  finally { setTimeout(() => URL.revokeObjectURL(url), 60_000); }
}
