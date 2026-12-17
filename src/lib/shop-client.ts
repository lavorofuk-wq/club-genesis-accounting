import { APP_BUILD_ID, APP_VERSION } from "./app-release";
import { assertCurrentClientRelease } from "./client-release";
import { auth } from "./firebase/client";

export type ShopAction = "workspace" | "day" | "submit" | "ranking" | "trialSearch" | "trialNew" | "trialRepeat"
  | "transportSettings" | "castTransport" | "driverTransport" | "beauty";

const reads: ShopAction[] = ["workspace", "day", "ranking", "trialSearch"];

export async function shopRequest<T = void>(action: ShopAction, payload: object): Promise<T> {
  const user = auth.currentUser;
  if (!user) throw new Error("再ログインしてください。");
  if (!reads.includes(action)) await assertCurrentClientRelease();
  const token = await user.getIdToken();
  if (auth.currentUser !== user) throw new Error("ログイン中の利用者が変わりました。");
  const response = await fetch("/api/shop", {
    method: "POST", cache: "no-store", redirect: "error",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ action, payload, version: APP_VERSION, buildId: APP_BUILD_ID }),
  });
  if (auth.currentUser !== user) throw new Error("ログイン中の利用者が変わりました。");
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.ok !== true) throw new Error(body?.error || "店舗データを確認できません。最新データを読み込んでください。");
  return body.value;
}
