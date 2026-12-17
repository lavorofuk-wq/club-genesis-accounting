import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { signInWithEmailAndPassword, type User } from "firebase/auth";
import { get, ref } from "firebase/database";
import { auth, database, environmentRoot, firebaseApp } from "@/lib/firebase/client";

export class ShopAuthError extends Error {}

const validUid = (uid: unknown): uid is string => typeof uid === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(uid);
let session: Promise<User> | undefined;

async function systemUser() {
  let raw = process.env.GMS_SHOP_SERVER;
  if (!raw && !process.env.VERCEL && process.env.LOCALAPPDATA && environmentRoot() === "accounting-dev") {
    raw = await readFile(join(process.env.LOCALAPPDATA, "ClubGenesisGMS", "shop-dev.json"), "utf8");
  }
  if (!raw) throw new Error("未設定");
  const credentials = JSON.parse(raw);
  if (!validUid(credentials.uid) || credentials.workspace !== environmentRoot()) throw new Error("環境不一致");
  const { user } = await signInWithEmailAndPassword(auth, credentials.email, credentials.password);
  if (user.uid !== credentials.uid) throw new Error("接続先不一致");
  return user;
}

// 各要求の本人確認は Firebase Authentication に委ねる。サーバーの SDK で利用者としてログインしない。
async function verifiedShopUid(authorization: string | null) {
  const idToken = authorization?.match(/^Bearer ([a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)$/i)?.[1];
  if (!idToken || idToken.length > 16384) throw new ShopAuthError();
  const { projectId, apiKey } = firebaseApp.options;
  const lookup = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + apiKey, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken }),
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(12000),
  });
  if (!lookup.ok) throw new ShopAuthError();
  const { users } = await lookup.json();
  if (!Array.isArray(users) || users.length !== 1 || users[0]?.disabled || !validUid(users[0]?.localId)) throw new ShopAuthError();
  const user = users[0];
  try {
    const claims = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString());
    if (claims.sub !== user.localId || claims.aud !== projectId || claims.iss !== "https://securetoken.google.com/" + projectId
      || !Number.isFinite(claims.exp) || claims.exp <= Date.now() / 1000 || !Number.isFinite(claims.auth_time)
      || claims.auth_time < Number(user.validSince || 0)) throw new ShopAuthError();
  } catch { throw new ShopAuthError(); }
  return user.localId as string;
}

export async function authorizeShop(authorization: string | null) {
  const uid = await verifiedShopUid(authorization);
  session ??= systemUser().catch(error => { session = undefined; throw error; });
  const service = await session;
  const role = (id: string) => get(ref(database, "users/" + id + "/role")).then(snapshot => snapshot.val());
  const [serverRole, actorRole] = await Promise.all([role(service.uid), role(uid)]);
  if (serverRole !== (environmentRoot() === "accounting" ? "shopServerMain" : "shopServerDev") || actorRole !== "shop") {
    throw new ShopAuthError();
  }
  return { uid, service };
}
