import type { User } from "firebase/auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { shopOperation } from "./operations";
import { ShopInputError } from "./projection";

const read = vi.hoisted(() => vi.fn());
vi.mock("firebase/database", () => ({ get: read }));
vi.mock("@/lib/firebase/client", () => ({ rootRef: (path: string) => path }));
vi.mock("@/lib/firebase/repository", () => ({}));

const actor = { uid: "shop_1", service: { uid: "service_1" } as User };
const receipt = "9a86a03e-9ca1-4d6d-854f-1b6cf13f2cec";
const proof = { receipt, id: "daily_20260909", businessDate: "2026-09-09",
  submissionId: "pos-1", checksum: "a".repeat(64) };
const saved = {
  status: "submitted", submittedBy: actor.service.uid, shopOperatorUid: actor.uid,
  shopSubmissionReceipt: receipt, businessDate: proof.businessDate,
  submissionId: proof.submissionId, checksum: proof.checksum, expenses: [{ payee: "非公開" }],
};
const check = (payload: object = proof) => shopOperation(actor, "submitReceipt", payload);

describe("通信切断後の店舗送信結果の確認", () => {
  beforeEach(() => { read.mockReset(); });

  it("新規送信した本人の操作を1件だけ読み、結果は真偽値だけを返す", async () => {
    read.mockResolvedValue({ val: () => saved });
    expect(await check()).toBe(true);
    expect(read).toHaveBeenCalledExactlyOnceWith("history/" + proof.id);
  });

  it("同じPOSの再送は再編集元の版も照合し、直後の承認で更新されても確認できる", async () => {
    const version = "2026-09-10T12:34:56.000Z";
    read.mockResolvedValue({ val: () => ({ ...saved, previousUpdatedAt: version, status: "approved", updatedAt: "new" }) });
    expect(await check({ ...proof, expectedUpdatedAt: version })).toBe(true);
    expect(await check({ ...proof, expectedUpdatedAt: "different" })).toBe(false);
    expect(await check()).toBe(false);
  });

  it.each([null, { ...saved, shopOperatorUid: "otherShop" }, { ...saved, submittedBy: "otherService" },
    { ...saved, shopSubmissionReceipt: "different" }, { ...saved, shopSubmissionReceipt: undefined },
    { ...saved, businessDate: "2026-09-08" }, { ...saved, checksum: "b".repeat(64) },
    { ...saved, submissionId: "other" },
  ])("別操作・未保存・旧日次の内容を開示せず成功扱いしない %#", async (record) => {
    read.mockResolvedValue({ val: () => record });
    expect(await check()).toBe(false);
  });

  it.each([{ id: "x/y" }, { id: "__proto__" }, { receipt: "" }, { receipt: undefined },
    { businessDate: "2026-09-31" }, { checksum: "x" }, { shopOperatorUid: actor.uid },
  ])("不正な照合要求は読取前に拒否する %#", async (invalid) => {
    await expect(check({ ...proof, ...invalid })).rejects.toThrow(ShopInputError);
    expect(read).not.toHaveBeenCalled();
  });
});
