import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shopRequest, ShopSubmissionUnconfirmed } from "./shop-client";

const mocks = vi.hoisted(() => ({
  auth: { currentUser: { getIdToken: async () => "test" } }, release: vi.fn(), fetch: vi.fn(),
}));
vi.mock("./firebase/client", () => ({ auth: mocks.auth }));
vi.mock("./client-release", () => ({ assertCurrentClientRelease: mocks.release }));

describe("店舗送信の応答", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", mocks.fetch);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([
    () => Promise.reject(new Error("通信切断")),
    () => Response.json({ ok: false, error: "通信エラー" }, { status: 503 }),
    () => new Response(""),
    () => new Response("{"),
    () => Response.json({}),
  ])("送信の応答が不明なら書込みを再実行しない %#", async (response) => {
    mocks.fetch.mockImplementationOnce(async () => response());
    await expect(shopRequest("submit", {})).rejects.toMatchObject({ name: "ShopSubmissionUnconfirmed" });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it("入力不備などの明確な拒否はそのまま伝える", async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ ok: false, error: "照合し直してください。" }, { status: 400 }));
    await expect(shopRequest("submit", {})).rejects.toThrow("照合し直してください。");
  });

  it("受領確認は読取であり、応答のfalseを保持する", async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ ok: true, value: false }));
    expect(await shopRequest("submitReceipt", {})).toBe(false);
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it("送信前の版確認失敗と別のアクションには適用しない", async () => {
    mocks.release.mockRejectedValueOnce(new Error("更新してください"));
    await expect(shopRequest("submit", {})).rejects.toThrow("更新してください");
    expect(mocks.fetch).not.toHaveBeenCalled();
    mocks.fetch.mockRejectedValueOnce(new Error("切断"));
    await expect(shopRequest("beauty", {})).rejects.not.toBeInstanceOf(ShopSubmissionUnconfirmed);
  });
});
