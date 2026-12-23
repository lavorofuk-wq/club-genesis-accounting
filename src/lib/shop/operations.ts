import { z } from "zod";
import type { User } from "firebase/auth";
import { get } from "firebase/database";
import { rootRef } from "@/lib/firebase/client";
import { isCastMonth } from "@/domain/cast-monthly";
import { realBusinessDate } from "@/domain/trial-days";
import { trialConfirmation, trialConflict, trialNameIds } from "@/domain/trial-registration";
import type { DailyClosing } from "@/domain/gms";
import { shopRanking } from "@/domain/shop-ranking";
import { findRepeatTrials } from "@/components/trial-history";
import {
  loadWorkspaceData, saveBeautyAllowanceDay, saveCast, saveCastTransportDay, saveDriverTransportDay,
  saveStaff, saveTransportSettings, submitClosing, updateTrialDay,
} from "@/lib/firebase/repository";
import { ensure, permittedDay, searchTrial, shopDay, shopWorkspace, ShopInputError } from "./projection";
import { prepareShopSubmission } from "./submission";

const key = z.string().regex(/^[A-Za-z0-9_-]+$/).refine(k => !Object.hasOwn(Object.prototype, k));
const month = z.string().refine(isCastMonth);
const date = z.string().refine(realBusinessDate);
const amount = z.number().int().nonnegative();
const name = z.string().trim().min(1);
const day = { businessDate: date, closingId: key.optional(), expectedUpdatedAt: z.string().min(1).optional() };
const receipt = z.uuidv4();
const trial = { ...day, kind: z.enum(["cast", "staff"]), name };
const rate = z.number().int().positive();
const daily = { month, id: key, date, revision: amount };
const command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("workspace"), payload: z.strictObject({ month }) }),
  z.object({ action: z.literal("ranking"), payload: z.strictObject({ month }) }),
  z.object({ action: z.literal("day"), payload: z.strictObject({ ...day,
    references: z.array(z.strictObject({ name: z.string(), kind: z.enum(["regular", "trial", "dispatch"]) })),
    items: z.array(z.strictObject({ kind: z.enum(["keepBottle", "champagneWine"]), name: z.string(), salePrice: z.number().nonnegative() })),
  }) }),
  z.object({ action: z.literal("trialSearch"), payload: z.strictObject(trial) }),
  z.object({ action: z.literal("trialNew"), payload: z.strictObject({ ...trial, rate, distinct: z.boolean(),
    confirmation: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    legalName: z.string(), note: z.string(), introducerId: z.union([key, z.literal("")]).optional() }) }),
  z.object({ action: z.literal("trialRepeat"), payload: z.strictObject({ ...trial, rate, personId: key, personVersion: z.string().min(1) }) }),
  z.object({ action: z.literal("transportSettings"), payload: z.strictObject({ month, settings: z.strictObject({
    revision: amount, castRegistrations: z.record(key, z.strictObject({ amounts: z.array(rate) })),
    remoteAmounts: z.array(rate), updatedAt: z.string().optional(), updatedBy: z.string().optional(),
  }) }) }),
  z.object({ action: z.literal("castTransport"), payload: z.strictObject({ ...daily, amount }) }),
  z.object({ action: z.literal("driverTransport"), payload: z.strictObject({ ...daily, entries: z.record(key, rate) }) }),
  z.object({ action: z.literal("beauty"), payload: z.strictObject({ ...daily, eligible: z.boolean() }) }),
  z.object({ action: z.literal("submitReceipt"), payload: z.strictObject({
    receipt, id: key.max(768), businessDate: date, expectedUpdatedAt: day.expectedUpdatedAt,
    submissionId: z.string().min(1), checksum: z.string().regex(/^[0-9a-f]{64}$/),
  }) }),
  z.object({ action: z.literal("submit"), payload: z.strictObject({
    receipt,
    expectedUpdatedAt: day.expectedUpdatedAt,
    // 明細の整合性は準備処理・既存の POS / 日次 / 現金検証をすべて通してから書き込む。
    value: z.looseObject({ id: key, businessDate: date, status: z.literal("submitted"),
      casts: z.array(z.looseObject({ masterId: key })), staffWork: z.array(z.looseObject({ staffId: key })),
      drivers: z.array(z.looseObject({ driverId: key })), cash: z.object({}).loose(), posSnapshot: z.object({}).loose(),
    }),
  }) }),
]);

export async function shopOperation(actor: { service: User; uid: string }, action: unknown, payload: unknown) {
  const parsed = command.safeParse({ action, payload });
  if (!parsed.success) throw new ShopInputError("店舗の操作または入力内容が正しくありません。");
  const { service } = actor;
  const { action: type, payload: p } = parsed.data;
  if ("date" in p) ensure(p.date.startsWith(p.month + "-"), "対象月と営業日が一致しません。");
  switch (type) {
    case "transportSettings": return saveTransportSettings(p.settings, p.month, service);
    case "castTransport": return saveCastTransportDay(p.month, p.id, p.date, p.amount, p.revision, service);
    case "driverTransport": return saveDriverTransportDay(p.month, p.id, p.date, p.entries, p.revision, service);
    case "beauty": return saveBeautyAllowanceDay(p.month, p.id, p.date, p.eligible, p.revision, service);
    case "workspace": return shopWorkspace(await loadWorkspaceData("shop", p.month), p.month);
    case "ranking": return shopRanking(await loadWorkspaceData("accounting"), p.month);
    case "day": return shopDay(await loadWorkspaceData("shop", p.businessDate.slice(0, 7)), p);
    case "submitReceipt": {
      // 応答を受け取れなかった店舗本人に、当該操作が反映されたかだけを返す。
      // 同じPOSを再送するため、POS IDや日付だけで成功とは判定できない。
      const saved = (await get(rootRef(`history/${p.id}`))).val();
      return saved?.shopSubmissionReceipt === p.receipt && saved.shopOperatorUid === actor.uid
        && saved.submittedBy === service.uid && saved.businessDate === p.businessDate
        && saved.submissionId === p.submissionId && saved.checksum === p.checksum
        && saved.previousUpdatedAt === p.expectedUpdatedAt;
    }
    case "submit": {
      const data = await loadWorkspaceData("shop", p.value.businessDate.slice(0, 7));
      const prepared = prepareShopSubmission(data, p.value as DailyClosing, p.expectedUpdatedAt);
      const submission = { ...prepared, shopSubmissionReceipt: p.receipt };
      await submitClosing(submission, service, p.expectedUpdatedAt, actor.uid);
      return;
    }
  }

  const target = p.businessDate.slice(0, 7);
  const data = await loadWorkspaceData("shop", target);
  permittedDay(data, p.businessDate, p.closingId, p.expectedUpdatedAt);
  if (type === "trialSearch") return searchTrial(data, p.kind, p.businessDate, p.name);
  const people = p.kind === "cast" ? data.casts : data.staff;
  if (type === "trialRepeat") {
    const person = findRepeatTrials(people, p.name, p.businessDate).find(row => row.id === p.personId);
    ensure(person && person.updatedAt === p.personVersion, "体入記録が変わりました。もう一度検索してください。");
    await updateTrialDay(p.kind, person, p.businessDate, p.rate, "add", service);
    return person.id;
  }
  const knownIds = trialNameIds(people, p.name, p.businessDate);
  if (knownIds.length || p.distinct) {
    const confirmation = await trialConfirmation(p.kind, p.name, p.businessDate, knownIds);
    if (!p.distinct) return { duplicate: true, confirmation };
    ensure(knownIds.length > 0 && p.confirmation === confirmation, trialConflict);
  }
  const fields = { name: p.name, status: "trial" as const, trialDate: p.businessDate, trialHourlyRate: p.rate, note: p.note.trim() };
  if (p.kind === "staff") return { id: await saveStaff(fields, service, p.businessDate, knownIds) };
  ensure(p.legalName.trim(), "本名を入力してください。");
  ensure(!p.introducerId || data.introducers.some(row => row.id === p.introducerId), "紹介者を再選択してください。");
  return { id: await saveCast({ ...fields, legalName: p.legalName.trim(), introducerId: p.introducerId || undefined, hourlyRates: {} },
    service, target, p.businessDate, knownIds) };
}
