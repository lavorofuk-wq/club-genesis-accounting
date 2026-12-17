import { APP_BUILD_ID, APP_VERSION, PRODUCTION_ORIGIN } from "@/lib/app-release";
import { authorizeShop, ShopAuthError } from "@/lib/shop/auth";
import { shopOperation } from "@/lib/shop/operations";
import { ShopInputError } from "@/lib/shop/projection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function reply(status: number, body: object) {
  return Response.json(body, { status, headers: {
    "Cache-Control": "private, no-store, max-age=0", "CDN-Cache-Control": "no-store",
    "Vercel-CDN-Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
  } });
}
const failure = (status: number, error: string) => reply(status, { ok: false, error });

export async function POST(request: Request) {
  try {
    const origin = request.headers.get("origin");
    const site = new URL(origin || request.url);
    if ((site.origin === PRODUCTION_ORIGIN) !== (process.env.VERCEL_ENV === "production")) {
      return failure(403, "正規の環境から開いてください。");
    }
    if (request.headers.get("sec-fetch-site") === "cross-site" ||
      (origin && new URL(origin).host !== (request.headers.get("host") || new URL(request.url).host))) {
      return failure(403, "同じサイトから操作してください。");
    }
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
      return failure(415, "入力形式が正しくありません。");
    }
    const body = await request.json().catch(() => null);
    if (!body || body.version !== APP_VERSION || body.buildId !== APP_BUILD_ID) {
      return failure(409, "最新版に更新し、再度操作してください。");
    }
    const actor = await authorizeShop(request.headers.get("authorization"));
    const value = await shopOperation(actor, body.action, body.payload);
    return reply(200, { ok: true, value });
  } catch (error) {
    if (error instanceof ShopAuthError) return failure(403, "店舗の操作権限を確認できません。再ログインしてください。");
    if (error instanceof ShopInputError) return failure(400, error.message);
    // 原本の金額・氏名・Firebase のパス等を含む例外をそのまま返さない。
    const message = error instanceof Error ? error.message : "";
    if (/更新され|別の端末|月次確定|差戻し/.test(message)) return failure(409, "データの状態が変わりました。最新データを読み込んでください。");
    if (/現金|補充|返済/.test(message)) return failure(409, "現金の記録を確認してください。後日の補充・返済に影響する変更はOPにご相談ください。");
    if (/送迎|美容室/.test(message)) return failure(409, "対象日の出勤・登録内容をご確認のうえ、最新データを読み込んでください。");
    if (/体入|時給/.test(message)) return failure(409, "体入登録の状態・日付・時給を再確認してください。");
    if (/POS|JSON/.test(message)) return failure(400, "POSの内容・重複を確認して再度読み込んでください。");
    return failure(503, "店舗データを確認できません。通信状態と最新データをご確認ください。");
  }
}
