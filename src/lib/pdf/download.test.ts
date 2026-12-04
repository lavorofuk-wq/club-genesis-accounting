import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadRankingPdf } from "./download";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
describe("PDFダウンロード", () => {
  it.each([false, true])("PDF MIMEとファイル名を設定し、click失敗=%sでも60秒後にURLを解放する", (fail) => {
    vi.useFakeTimers();
    const click = vi.fn(() => { if (fail) throw new Error("click failed"); });
    const anchor = { href: "", download: "", click };
    const create = vi.fn((_blob: Blob) => "blob:ranking"), revoke = vi.fn();
    vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: revoke });
    vi.stubGlobal("document", { createElement: vi.fn(() => anchor) });
    const run = () => downloadRankingPdf(new Uint8Array([37, 80, 68, 70]), "売上順位表.pdf");
    if (fail) expect(run).toThrow("click failed"); else run();
    expect(create.mock.calls[0][0]).toBeInstanceOf(Blob);
    expect((create.mock.calls[0][0] as Blob).type).toBe("application/pdf");
    expect(anchor).toMatchObject({ href: "blob:ranking", download: "売上順位表.pdf" });
    expect(click).toHaveBeenCalledOnce(); expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(59_999); expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:ranking");
  });
});
