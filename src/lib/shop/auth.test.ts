import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_BUILD_ID, APP_VERSION, DEVELOPMENT_ORIGIN, PRODUCTION_ORIGIN } from "@/lib/app-release";

// Firebase、認証情報の読込、店舗の実データ操作を全て置換し、認証とHTTP応答だけを検証する。
const mocks = vi.hoisted(() => ({
  readFile: vi.fn(), signIn: vi.fn(), lookup: vi.fn(), get: vi.fn(), operation: vi.fn(),
  roles: new Map<string, string>(),
}));
vi.mock("node:fs/promises", () => ({ readFile: mocks.readFile }));
vi.mock("firebase/auth", () => ({ signInWithEmailAndPassword: mocks.signIn }));
vi.mock("firebase/database", () => ({ ref: (_db: unknown, path: string) => path, get: mocks.get }));
vi.mock("@/lib/firebase/client", () => ({
  auth: {}, database: {}, firebaseApp: { options: { projectId: "test-project", apiKey: "test-api" } },
  environmentRoot: () => process.env.VERCEL_ENV === "production" ? "accounting" : "accounting-dev",
}));
vi.mock("@/lib/shop/operations", () => ({ shopOperation: mocks.operation }));

const uid = "test-shop-user";
const service = { uid: "test-service", privateProperty: "private-service" };
const actorPath = "users/" + uid + "/role";
const servicePath = "users/" + service.uid + "/role";
const viewer = { localId: uid, validSince: "100" };
const now = 1777777777;
const payload = { month: "2026-09" };
const body = { action: "ranking", payload, version: APP_VERSION, buildId: APP_BUILD_ID };
const credentials = (workspace = "accounting-dev") => JSON.stringify({
  uid: service.uid, workspace, email: "test@example.invalid", password: "private-password",
});

function bearer(overrides: Record<string, unknown> = {}) {
  const claims = { sub: uid, aud: "test-project", iss: "https://securetoken.google.com/test-project",
    exp: now + 3600, auth_time: now - 1, ...overrides };
  return "Bearer test." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".signature";
}
function deploy(production: boolean) {
  vi.stubEnv("VERCEL_ENV", production ? "production" : "preview");
  vi.stubEnv("GMS_SHOP_SERVER", credentials(production ? "accounting" : "accounting-dev"));
  mocks.roles.set(servicePath, production ? "shopServerMain" : "shopServerDev");
}
function request(origin = DEVELOPMENT_ORIGIN, changes: Record<string, string> = {}, data = JSON.stringify(body)) {
  return new Request(origin + "/api/shop", {
    method: "POST", headers: { origin, host: new URL(origin).host, authorization: bearer(),
      "content-type": "application/json; charset=utf-8", ...changes }, body: data,
  });
}
async function post(input = request()) {
  const { POST } = await import("../../../app/api/shop/route");
  const response = await POST(input);
  expect(response.headers.get("cache-control")).toContain("private");
  for (const name of ["cache-control", "cdn-cache-control", "vercel-cdn-cache-control"]) {
    expect(response.headers.get(name)).toContain("no-store");
  }
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  const json = await response.json();
  expect(JSON.stringify(json)).not.toMatch(/private-|原本テスト|9876543|users\/|test-shop-user|test-service|Bearer |signature/);
  return { status: response.status, json };
}

beforeEach(() => {
  vi.resetModules(); // systemUser の認証セッションを試験ごとに分離する。
  vi.resetAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(now * 1000);
  vi.stubGlobal("fetch", mocks.lookup);
  vi.stubEnv("VERCEL", "1");
  vi.stubEnv("LOCALAPPDATA", "mock-only");
  mocks.roles.clear();
  mocks.roles.set(actorPath, "shop");
  deploy(false);
  mocks.signIn.mockResolvedValue({ user: service });
  mocks.lookup.mockImplementation(async () => Response.json({ users: [viewer] }));
  mocks.get.mockImplementation(async (path: string) => ({ val: () => mocks.roles.get(path) ?? null }));
  mocks.operation.mockResolvedValue({ rows: [] });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("店舗APIの認証と環境分離", () => {
  it.each([false, true])("環境に対応するサーバー権限＋店舗権限だけ許可する（本番=%s）", async (production) => {
    deploy(production);
    const response = await post(request(production ? PRODUCTION_ORIGIN : DEVELOPMENT_ORIGIN));
    expect(response).toEqual({ status: 200, json: { ok: true, value: { rows: [] } } });
    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=test-api",
      expect.objectContaining({ method: "POST", cache: "no-store", redirect: "error",
        body: JSON.stringify({ idToken: bearer().slice(7) }) }));
    expect(mocks.get.mock.calls.map(([path]) => path).sort()).toEqual([actorPath, servicePath].sort());
    expect(mocks.operation).toHaveBeenCalledExactlyOnceWith({ uid, service }, "ranking", payload);
    expect(mocks.readFile).not.toHaveBeenCalled();
  });

  it.each([false, true])("本番URLとサーバー環境が一致しなければ操作しない（本番=%s）", async (production) => {
    deploy(production);
    const response = await post(request(production ? DEVELOPMENT_ORIGIN : PRODUCTION_ORIGIN));
    expect(response.status).toBe(403);
    expect(mocks.operation).not.toHaveBeenCalled();
  });

  it.each(["op", "accounting", "shopServerDev", "shopServerMain", "unknown", null])("利用者の権限が%sでは許可しない", async (role) => {
    if (role) mocks.roles.set(actorPath, role); else mocks.roles.delete(actorPath);
    expect((await post()).status).toBe(403);
    expect(mocks.operation).not.toHaveBeenCalled();
  });

  it.each([[true, "shopServerDev"], [false, "shopServerMain"], [true, "op"], [false, "shop"]] as const)(
    "サーバー権限の組合せ不一致を拒否する（本番=%s、権限=%s）", async (production, role) => {
      deploy(production);
      mocks.roles.set(servicePath, role);
      expect((await post(request(production ? PRODUCTION_ORIGIN : DEVELOPMENT_ORIGIN))).status).toBe(403);
      expect(mocks.operation).not.toHaveBeenCalled();
    });

  it("同一セッションでも本人と両権限を再確認し、削除・変更の直後からアクセスを拒否する", async () => {
    expect((await post()).status).toBe(200);
    mocks.roles.delete(actorPath);
    expect((await post()).status).toBe(403);
    mocks.roles.set(actorPath, "shop");
    mocks.roles.set(servicePath, "op");
    expect((await post()).status).toBe(403);
    expect(mocks.lookup).toHaveBeenCalledTimes(3);
    expect(mocks.get).toHaveBeenCalledTimes(6);
    expect(mocks.signIn).toHaveBeenCalledOnce();
    expect(mocks.operation).toHaveBeenCalledOnce();
  });

  it("同時リクエストでも本人確認は各要求で行い、利用者の識別情報を混同しない", async () => {
    const other = "other-user";
    mocks.roles.set("users/" + other + "/role", "accounting");
    mocks.lookup.mockImplementation(async (_url, init) =>
      Response.json({ users: [{ localId: init.body.includes(bearer({ sub: other }).slice(7)) ? other : uid }] }));
    const results = await Promise.all([post(), post(request(DEVELOPMENT_ORIGIN, { authorization: bearer({ sub: other }) }))]);
    expect(results.map((result) => result.status)).toEqual([200, 403]);
    expect(mocks.lookup).toHaveBeenCalledTimes(2);
    expect(mocks.signIn).toHaveBeenCalledOnce();
    expect(mocks.operation).toHaveBeenCalledExactlyOnceWith({ uid, service }, "ranking", payload);
  });

  it("未設定のデプロイ環境ではローカル認証情報を読まない", async () => {
    vi.stubEnv("GMS_SHOP_SERVER", undefined);
    expect((await post()).status).toBe(503);
    expect(mocks.signIn).not.toHaveBeenCalled();
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(mocks.operation).not.toHaveBeenCalled();
  });

  it("ローカル開発では開発用の認証情報だけで接続する", async () => {
    vi.stubEnv("GMS_SHOP_SERVER", undefined);
    vi.stubEnv("VERCEL_ENV", undefined);
    vi.stubEnv("VERCEL", undefined);
    mocks.readFile.mockResolvedValue(credentials());
    expect((await post(request("http://localhost:3000"))).status).toBe(200);
    expect(mocks.readFile).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/shop-dev\.json$/), "utf8");
  });

  it("サーバー認証設定の環境・UID不一致時に処理せず、失敗後の再検証で復帰する", async () => {
    vi.stubEnv("GMS_SHOP_SERVER", credentials("accounting"));
    expect((await post()).status).toBe(503);
    expect(mocks.signIn).not.toHaveBeenCalled();
    vi.stubEnv("GMS_SHOP_SERVER", credentials());
    mocks.signIn.mockResolvedValueOnce({ user: { uid: "wrong-user" } });
    expect((await post()).status).toBe(503);
    expect(mocks.operation).not.toHaveBeenCalled();
    expect((await post()).status).toBe(200);
    expect(mocks.operation).toHaveBeenCalledOnce();
  });
});

describe("店舗利用者の検証", () => {
  it.each(["", "missing", "Bearer bad", "Bearer a." + "x".repeat(16384) + ".b"])("認証ヘッダーの欠損・形式不正・過長を本人照会前に拒否する（%#）", async (header) => {
    const input = request();
    if (!header) input.headers.delete("authorization"); else input.headers.set("authorization", header);
    expect((await post(input)).status).toBe(403);
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.signIn).not.toHaveBeenCalled();
    expect(mocks.operation).not.toHaveBeenCalled();
  });

  it.each([{ sub: "other" }, { aud: "another-project" }, { iss: "another-issuer" }, { exp: now },
    { exp: null }, { auth_time: 99 }, { auth_time: null }])("本人・プロジェクト・有効期限・失効時刻の不一致を拒否する（%#）", async (claims) => {
    expect((await post(request(DEVELOPMENT_ORIGIN, { authorization: bearer(claims) }))).status).toBe(403);
    expect(mocks.signIn).not.toHaveBeenCalled();
    expect(mocks.operation).not.toHaveBeenCalled();
  });

  it.each([[], [viewer, viewer], [{ ...viewer, disabled: true }], [{ localId: "bad/id" }], [{}]])(
    "本人確認が成立しなければDBへのアクセス前に停止する（%#）", async (...users) => {
      mocks.lookup.mockResolvedValueOnce(Response.json({ users }));
      expect((await post()).status).toBe(403);
      expect(mocks.signIn).not.toHaveBeenCalled();
      expect(mocks.get).not.toHaveBeenCalled();
      expect(mocks.operation).not.toHaveBeenCalled();
    });

  it("本人照会の拒否や通信失敗時も原文を表示しない", async () => {
    mocks.lookup.mockResolvedValueOnce(Response.json({ error: "private-account" }, { status: 401 }))
      .mockRejectedValueOnce(new Error("private-network"));
    expect((await post()).status).toBe(403);
    expect((await post()).status).toBe(503);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.operation).not.toHaveBeenCalled();
  });
});

describe("店舗APIの要求と応答", () => {
  it.each([["origin", "https://other.invalid"], ["sec-fetch-site", "cross-site"]])("別サイトからの要求を拒否する（%s）", async (key, value) => {
    expect((await post(request(DEVELOPMENT_ORIGIN, { [key]: value }))).status).toBe(403);
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.operation).not.toHaveBeenCalled();
  });

  it.each([true, false])("OriginがないときもURLと環境を照合する（本番=%s）", async (production) => {
    deploy(production);
    const input = request(production ? DEVELOPMENT_ORIGIN : PRODUCTION_ORIGIN);
    input.headers.delete("origin");
    expect((await post(input)).status).toBe(403);
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.operation).not.toHaveBeenCalled();
  });

  it("JSON以外、破損データ、異なるバージョンとビルドを拒否する", async () => {
    expect((await post(request(DEVELOPMENT_ORIGIN, { "content-type": "text/plain" }))).status).toBe(415);
    for (const input of ["{", JSON.stringify({ ...body, version: "old" }), JSON.stringify({ ...body, buildId: "old" })]) {
      expect((await post(request(DEVELOPMENT_ORIGIN, {}, input))).status).toBe(409);
    }
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.operation).not.toHaveBeenCalled();
  });

  it.each([["月次確定", 409], ["差戻し", 409], ["現金", 409], ["送迎", 409], ["美容室", 409],
    ["体入", 409], ["POS", 400], ["内部エラー", 503]] as const)("内部例外は原本情報を含めず定型文にする（%s）", async (category, status) => {
    mocks.operation.mockRejectedValueOnce(new Error(category + "：原本テスト 9876543円 users/private-record"));
    const result = await post();
    expect(result.status).toBe(status);
    expect(result.json).toEqual({ ok: false, error: expect.any(String) });
  });

  it("権限読込エラーのパスやサービス情報を含めない", async () => {
    mocks.get.mockRejectedValueOnce(new Error("users/private-record"));
    expect((await post()).status).toBe(503);
    expect(mocks.operation).not.toHaveBeenCalled();
  });

  it("公開用に定義した入力エラーだけは利用者へ伝える", async () => {
    const { ShopInputError } = await import("./projection");
    mocks.operation.mockRejectedValueOnce(new ShopInputError("営業日を選んでください。"));
    expect(await post()).toEqual({ status: 400, json: { ok: false, error: "営業日を選んでください。" } });
  });
});
