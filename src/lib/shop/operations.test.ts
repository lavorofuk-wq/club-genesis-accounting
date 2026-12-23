import { beforeEach, describe, it, expect, vi } from "vitest";
import type { User } from "firebase/auth";
import type { AccountingWorkspaceData } from "@/domain/month-accounting";
import { shopOperation } from "./operations";
import { ShopInputError } from "./projection";
import { transportCastDays } from "@/domain/transport";

const repo = vi.hoisted(() => ({
  loadWorkspaceData: vi.fn(), saveBeautyAllowanceDay: vi.fn(), saveCast: vi.fn(), saveCastTransportDay: vi.fn(),
  saveDriverTransportDay: vi.fn(), saveStaff: vi.fn(), saveTransportSettings: vi.fn(), submitClosing: vi.fn(), updateTrialDay: vi.fn(),
}));
vi.mock("@/lib/firebase/repository", () => repo);
const month = "2026-09", date = "2026-09-15";
const actor = { uid: "test_shop", service: { uid: "test_service" } as User };
const call = (type: string, payload: unknown) => shopOperation(actor, type, JSON.parse(JSON.stringify(payload)));
const member = { id: "member", name: "青", status: "active", hiredAt: "2026-01-01", legalName: "非公開本名",
  note: "非公開備考", hourlyRates: { [month]: 123456 }, updatedAt: "version" };
const trial = { id: "trial", name: "白", legalName: "体験者", status: "trial", trialDate: "2026-09-01",
  note: "同一人物確認", trialHourlyRate: 3400, updatedAt: "first" };
function closing(businessDate: string, status: string) {
  return { id: "daily_" + businessDate.replaceAll("-", ""), businessDate, status, updatedAt: "last",
    returnReason: "差戻し理由", submittedBy: "非公開UID", submissionId: status, posSnapshot: { raw: "POS-" + status },
    sales: { totalSales: 450000 }, expenses: [{ payee: "支払先-" + status }],
    casts: [{ masterId: "member", posCastId: "pos", name: "青", kind: "regular", hourlyRate: 123456, transportFee: 500,
      beautyAllowance: 500, introducer: { id: "非公開条件" }, otherProperty: "非公開列" }],
    staffWork: [{ staffId: "staff", kind: "regular", hourlyRate: 123456 }, { staffId: "trial", kind: "trial", hourlyRate: 3400 }],
    drivers: [{ driverId: "driver", dailyRate: 123456, dailyPayment: 500 }],
    cash: { cashFloat: 200000, expectedClosingCash: 777777, secretField: "非公開経理" } };
}
function fixture() {
  return { casts: [member, trial, { ...trial, id: "aug", trialDate: "2026-08-01" }], archivedCasts: [],
    staff: [{ ...member, id: "staff", hourlyRate: 123456 }], archivedStaff: [],
    drivers: [{ ...member, id: "driver", dailyRate: 123456 }], cashFloat: 200000,
    liquor: [{ id: "wine", kind: "champagneWine", name: "ボトル", salePrice: 50000, costPrice: 15000 }],
    introducers: [{ id: "intro", name: "紹介", feeType: "非公開条件" }], introducerEntryEvents: [], introducerMonthEvents: [], introducerDeletionCommits: [],
    adjustments: [{ content: "非公開調整" }], monthStates: [], monthSnapshots: [{ secret: "非公開月次" }],
    closings: [closing("2026-08-01", "approved"), closing("2026-09-01", "approved"), closing("2026-09-02", "submitted"),
      closing("2026-09-03", "withdrawn"), closing("2026-09-17", "returned")],
    transportLegacyInputs: { [month]: [
      { id: "fee", castId: "member", castName: "青", kind: "transport", amount: 1000, label: "非公開名目", businessDate: "2026-09-01" },
      { id: "allowance", castId: "member", kind: "allowance", amount: 123456 },
    ] } } as unknown as AccountingWorkspaceData;
}
let data: AccountingWorkspaceData;
beforeEach(() => {
  vi.clearAllMocks();
  data = fixture();
  repo.loadWorkspaceData.mockResolvedValue(data);
});

describe("店舗用APIで渡す業務別のデータ", () => {
  it("差戻し以外の原本・単価・経理情報を除く。送迎と美容室は当月の必要項目だけ", async () => {
    const result = await call("workspace", { month }) as { store: AccountingWorkspaceData; work: AccountingWorkspaceData };
    const json = JSON.stringify(result);
    expect(json).not.toMatch(/非公開|123456|POS-(approved|submitted|withdrawn)|支払先-(approved|submitted|withdrawn)|2026-08-01/);
    expect(result.store.casts).toEqual([]);
    expect(result.store.closings.map(c => c.status)).toEqual(["returned"]);
    expect(result.store.closings[0]).toMatchObject({ returnReason: "差戻し理由", posSnapshot: { raw: "POS-returned" },
      staffWork: [{ hourlyRate: 0 }, { hourlyRate: 3400 }], drivers: [{ dailyRate: 0, dailyPayment: 500 }] });
    expect(JSON.stringify(result.work)).not.toMatch(/450000|777777|POS-|expenses|支払先/);
    expect(transportCastDays(result.work, month, "member").find(d => d.businessDate === "2026-09-01")?.amount).toBe(1500);
  });

  it("新規営業日には必要な照合候補だけを返し、前日余剰や給与情報を含めない", async () => {
    const result = await call("day", { businessDate: date, references: [{ name: "青", kind: "regular" }],
      items: [{ kind: "champagneWine", name: "ボトル", salePrice: 50000 }] });
    expect(result).toMatchObject({ cashContext: { previousClosingCash: 200000, openingShortfall: 0 },
      data: { casts: [{ id: "member" }], liquor: [{ costPrice: 15000 }], introducers: [{ id: "intro", name: "紹介" }] } });
    expect(JSON.stringify(result)).not.toMatch(/非公開|POS-|123456|777777|体験者/);
    data.closings.forEach(c => { c.cash.expectedClosingCash = 180000; });
    expect(await call("day", { businessDate: date, references: [], items: [] })).toMatchObject({
      cashContext: { openingShortfall: 20000 }, data: { casts: [], liquor: [] } });
  });

  it.each(["2026-09-01", "2026-09-02", "2026-09-03", "2026-09-17"])("登録済みの営業日 %s を新規扱いで開けない", async businessDate => {
    await expect(call("day", { businessDate, references: [], items: [] })).rejects.toThrow(ShopInputError);
    await expect(call("trialSearch", { kind: "cast", name: "白", businessDate })).rejects.toThrow(ShopInputError);
  });

  it("差戻しのIDと更新日時が一致した時だけ再編集を許可", async () => {
    const p = { businessDate: "2026-09-17", closingId: "daily_20260917", expectedUpdatedAt: "last", references: [], items: [] };
    await expect(call("day", p)).resolves.toBeDefined();
    await expect(call("day", { ...p, expectedUpdatedAt: "old" })).rejects.toThrow(ShopInputError);
    data.closings.at(-1)!.status = "submitted";
    await expect(call("day", p)).rejects.toThrow(ShopInputError);
    data.monthStates.push({ month, status: "closed", revision: 1, updatedBy: "test", updatedAt: "now" });
    await expect(call("day", { businessDate: date, references: [], items: [] })).rejects.toThrow(ShopInputError);
  });

  it("同月の完全一致のみ再体入でき、同名新規には確認を要求", async () => {
    const p = { kind: "cast", businessDate: date, name: "白" };
    expect(await call("trialSearch", { ...p, name: "白白" })).toEqual([]);
    expect(await call("trialSearch", p)).toMatchObject([{ person: { id: "trial", name: "白" }, previous: { date: "2026-09-01", rate: 3400 } }]);
    const payload = { ...p, personId: "trial", personVersion: "first", rate: 4000 };
    await expect(call("trialRepeat", { ...payload, personId: "aug" })).rejects.toThrow();
    await expect(call("trialRepeat", { ...payload, personVersion: "old" })).rejects.toThrow();
    expect(await call("trialRepeat", payload)).toBe("trial");
    expect(repo.updateTrialDay).toHaveBeenCalledWith("cast", trial, date, 4000, "add", actor.service);
    const register = { ...p, legalName: "体験者2", note: "", rate: 5000, distinct: false, introducerId: "" };
    const result = await call("trialNew", register) as { duplicate: boolean; confirmation: string };
    expect(result).toEqual({ duplicate: true, confirmation: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(repo.saveCast).not.toHaveBeenCalled();
    await expect(call("trialNew", { ...register, distinct: true })).rejects.toThrow("同名");
    await expect(call("trialNew", { ...register, distinct: true, confirmation: "0".repeat(64) })).rejects.toThrow("同名");
    repo.saveCast.mockResolvedValueOnce("new");
    const approved = { ...register, distinct: true, confirmation: result.confirmation };
    expect(await call("trialNew", approved)).toEqual({ id: "new" });
    expect(repo.saveCast).toHaveBeenCalledWith(expect.objectContaining({ status: "trial", trialDate: date, trialHourlyRate: 5000 }), actor.service, month, date, [trial.id]);
    data.casts.push({ ...data.casts[1], id: "new", trialDate: date });
    await expect(call("trialNew", approved)).rejects.toThrow("同名");
    expect(repo.saveCast).toHaveBeenCalledTimes(1);
  });

  it("体入スタッフも確認後の同名追加・営業日の変更を検出し、同月の別人だけ追加する", async () => {
    data.staff.push({ ...data.staff[0], id: "old", status: "trial", name: "山田", trialDate: date });
    const fields = { businessDate: date, kind: "staff", name: " 山田 ", legalName: "", note: "", rate: 2000, distinct: false };
    const result = await call("trialNew", fields) as { confirmation: string };
    expect(result).toEqual({ duplicate: true, confirmation: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const approved = { ...fields, distinct: true, confirmation: result.confirmation };
    await expect(call("trialNew", { ...approved, businessDate: "2026-09-16" })).rejects.toThrow("同名");
    repo.saveStaff.mockResolvedValueOnce("new");
    expect(await call("trialNew", approved)).toEqual({ id: "new" });
    expect(repo.saveStaff).toHaveBeenCalledWith(expect.objectContaining({ name: "山田" }), actor.service, date, ["old"]);
    data.staff.push({ ...data.staff[1], id: "new" });
    await expect(call("trialNew", approved)).rejects.toThrow("同名");
    expect(repo.saveStaff).toHaveBeenCalledTimes(1);
  });

  it("送迎・美容室は専用の保存を呼び、その他の原本取得を行わない", async () => {
    const fields = { month, date, id: "member", revision: 3 };
    await call("castTransport", { ...fields, amount: 2500 });
    await call("driverTransport", { ...fields, id: "driver", entries: { trip: 500 } });
    await call("beauty", { ...fields, eligible: false });
    expect(repo.saveCastTransportDay).toHaveBeenCalledWith(month, "member", date, 2500, 3, actor.service);
    expect(repo.saveDriverTransportDay).toHaveBeenCalledWith(month, "driver", date, { trip: 500 }, 3, actor.service);
    expect(repo.saveBeautyAllowanceDay).toHaveBeenCalledWith(month, "member", date, false, 3, actor.service);
    expect(repo.loadWorkspaceData).not.toHaveBeenCalled();
  });

  it.each([
    ["history", {}], ["workspace", { month, role: "op" }], ["ranking", { month: "../" }],
    ["trialSearch", { kind: "staff", name: "", businessDate: date }],
    ["trialNew", { kind: "staff", name: "1", rate: 1000, status: "active", note: "", distinct: true, legalName: "", businessDate: date }],
    ["beauty", { month, id: "x/y", date, revision: 0, eligible: true }],
    ["castTransport", { month, id: "m", date: "2026-10-01", revision: 1, amount: 500 }],
    ["driverTransport", { month, id: "driver", date, revision: 1, entries: { "x/y": 500 } }],
    ["submit", { value: { id: "../history" } }],
  ])("許可していない操作や入力を拒否する %s", async (type, payload) => {
    await expect(call(type as string, payload)).rejects.toThrow(ShopInputError);
    for (const mock of Object.values(repo)) expect(mock).not.toHaveBeenCalled();
  });
});
