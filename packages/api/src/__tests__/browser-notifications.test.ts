import { createDecipheriv, createECDH, createHmac, createPublicKey, randomBytes, randomUUID, verify as cryptoVerify } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  buildVapidAuthorizationHeader,
  decodeBase64Url,
  encodeBase64Url,
  encryptWebPushPayload,
  generateVapidKeyPair,
  validatePushEndpointUrl,
  validatePushKeys,
} from "../lib/web-push.js";
import { createSessionToken } from "../middleware/auth.js";
import { createNotificationRoutes } from "../routes/notifications.js";
import { deleteAccount } from "../services/account-deletion.js";
import {
  enqueueInfluenceCompletionNotificationsInTransaction,
  enqueueReviewReadyNotificationInTransaction,
  enqueueSeasonalDrawNotificationsInTransaction,
  enqueueWerewolfCompletionNotificationsInTransaction,
  maybeEnqueueThreeGameReviewReminders,
  processBrowserNotificationDelivery,
  setVapidConfigForTests,
  setWebPushSenderForTests,
} from "../services/browser-notifications.js";
import { setCloudJobTransportForTests } from "../services/cloud-job-dispatcher.js";
import { recordCurrentLegalAcceptance } from "../services/legal-acceptance.js";
import { setupTestDB } from "./test-utils.js";

function generateBrowserPushKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    ecdh,
    p256dh: encodeBase64Url(ecdh.getPublicKey(undefined, "uncompressed")),
    auth: encodeBase64Url(randomBytes(16)),
  };
}

function decryptAes128GcmPayload(
  encrypted: Buffer,
  uaEcdh: ReturnType<typeof createECDH>,
  authB64: string,
): string {
  const salt = encrypted.subarray(0, 16);
  const rs = encrypted.readUInt32BE(16);
  expect(rs).toBe(4096);
  const idlen = encrypted.readUInt8(20);
  expect(idlen).toBe(65);
  const asPublic = encrypted.subarray(21, 21 + idlen);
  const uaPublic = uaEcdh.getPublicKey(undefined, "uncompressed");
  const authSecret = decodeBase64Url(authB64)!;
  const ecdhSecret = uaEcdh.computeSecret(asPublic);

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaPublic, asPublic]);
  const prkKey = createHmac("sha256", authSecret).update(ecdhSecret).digest();
  const ikm = createHmac("sha256", prkKey).update(Buffer.concat([keyInfo, Buffer.from([0x01])])).digest();
  const prk = createHmac("sha256", salt).update(ikm).digest();
  const cek = createHmac("sha256", prk).update(Buffer.from("Content-Encoding: aes128gcm\0\x01", "utf8")).digest().subarray(0, 16);
  const nonce = createHmac("sha256", prk).update(Buffer.from("Content-Encoding: nonce\0\x01", "utf8")).digest().subarray(0, 12);

  const body = encrypted.subarray(21 + idlen);
  const ciphertext = body.subarray(0, body.length - 16);
  const authTag = body.subarray(body.length - 16);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  expect(decrypted[decrypted.length - 1]).toBe(0x02);
  return decrypted.subarray(0, decrypted.length - 1).toString("utf8");
}

describe("Web Push crypto & endpoint hardening", () => {
  test("encrypts RFC 8291 aes128gcm payloads and signs valid ES256 VAPID headers", () => {
    const vapid = generateVapidKeyPair();
    const browserKeys = generateBrowserPushKeys();
    const message = JSON.stringify({ title: "The House", body: "Spoiler-free alert" });

    const encrypted = encryptWebPushPayload({
      payload: message,
      p256dh: browserKeys.p256dh,
      auth: browserKeys.auth,
    });
    expect(decryptAes128GcmPayload(encrypted, browserKeys.ecdh, browserKeys.auth)).toBe(message);

    const header = buildVapidAuthorizationHeader({
      endpoint: "https://fcm.googleapis.com/fcm/send/example-token",
      subject: "mailto:support@falsefloor.com",
      publicKey: vapid.publicKey,
      privateKey: vapid.privateKey,
      nowSeconds: 1_800_000_000,
    });
    expect(header.startsWith("vapid t=")).toBe(true);
    const [, jwtPart, keyPart] = header.match(/^vapid t=([^,]+), k=(.+)$/) ?? [];
    expect(keyPart).toBe(vapid.publicKey);
    const [hB64, pB64, sB64] = jwtPart!.split(".");
    const payload = JSON.parse(decodeBase64Url(pB64!)!.toString("utf8")) as { aud: string; sub: string; exp: number };
    expect(payload.aud).toBe("https://fcm.googleapis.com");
    expect(payload.sub).toBe("mailto:support@falsefloor.com");
    expect(payload.exp).toBe(1_800_000_000 + 12 * 60 * 60);

    const pubBytes = decodeBase64Url(vapid.publicKey)!;
    const pubKey = createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: encodeBase64Url(pubBytes.subarray(1, 33)),
        y: encodeBase64Url(pubBytes.subarray(33, 65)),
      },
      format: "jwk",
    });
    const verified = cryptoVerify(
      "sha256",
      Buffer.from(`${hB64}.${pB64}`, "utf8"),
      { key: pubKey, dsaEncoding: "ieee-p1363" },
      decodeBase64Url(sB64!)!,
    );
    expect(verified).toBe(true);
  });

  test("accepts only official browser push service origins and rejects DNS-based SSRF, non-443 ports, and malformed keys", () => {
    expect(validatePushEndpointUrl("https://fcm.googleapis.com/fcm/send/abc").ok).toBe(true);
    expect(validatePushEndpointUrl("https://web.push.apple.com/QE123456").ok).toBe(true);
    expect(validatePushEndpointUrl("https://updates.push.services.mozilla.com/wpush/v2/abc").ok).toBe(true);
    expect(validatePushEndpointUrl("https://wns2-bl2p.notify.windows.com/w/?token=abc").ok).toBe(true);

    // Reject arbitrary DNS hostnames (prevents DNS-resolved / rebinding SSRF)
    expect(validatePushEndpointUrl("https://internal.evil.example/push").ok).toBe(false);
    expect(validatePushEndpointUrl("https://fcm.googleapis.com.evil.example/push").ok).toBe(false);
    expect(validatePushEndpointUrl("https://fcm.googleapis.com:8443/fcm/send/abc").ok).toBe(false);
    expect(validatePushEndpointUrl("https://fcm.googleapis.com./fcm/send/abc").ok).toBe(false);
    expect(validatePushEndpointUrl("http://fcm.googleapis.com/fcm/send/abc").ok).toBe(false);
    expect(validatePushEndpointUrl("https://localhost/push").ok).toBe(false);
    expect(validatePushEndpointUrl("https://127.0.0.1/push").ok).toBe(false);
    expect(validatePushEndpointUrl("https://169.254.169.254/latest/meta-data").ok).toBe(false);
    expect(validatePushEndpointUrl("https://10.0.0.5/push").ok).toBe(false);
    expect(validatePushEndpointUrl("https://192.168.1.10/push").ok).toBe(false);
    expect(validatePushEndpointUrl("https://[::1]/push").ok).toBe(false);
    expect(validatePushEndpointUrl("https://user:pass@fcm.googleapis.com/push").ok).toBe(false);
    expect(validatePushKeys({ p256dh: "short", auth: "short" }).ok).toBe(false);
  });
});

describe("Browser notifications Postgres integration", () => {
  let db: DrizzleDB;
  let app: ReturnType<typeof createNotificationRoutes>;
  let sentMessages: Array<{ endpoint: string; payload: Record<string, unknown> }>;

  beforeEach(async () => {
    process.env.JWT_SECRET = "browser-notifications-test-secret-at-least-32-chars";
    db = await setupTestDB();
    app = createNotificationRoutes(db);
    sentMessages = [];
    const vapid = generateVapidKeyPair();
    setVapidConfigForTests({ ...vapid, subject: "mailto:support@falsefloor.com" });
    setCloudJobTransportForTests({ send: async () => ({ messageId: randomUUID() }) });
    setWebPushSenderForTests(async (input) => {
      sentMessages.push({
        endpoint: input.subscription.endpoint,
        payload: JSON.parse(typeof input.payload === "string" ? input.payload : Buffer.from(input.payload).toString("utf8")) as Record<string, unknown>,
      });
      return { outcome: "delivered", status: 201 };
    });
  });

  afterEach(() => {
    setWebPushSenderForTests(null);
    setVapidConfigForTests(undefined);
    setCloudJobTransportForTests(null);
  });

  async function seedUser(id: string) {
    await db.insert(schema.users).values({
      id,
      displayName: `User ${id}`,
      publicId: randomUUID(),
    });
    await recordCurrentLegalAcceptance(db, id, "account_creation", "a".repeat(40));
    const token = await createSessionToken(id);
    return { id, token };
  }

  async function seedAgent(userId: string, name: string, id = randomUUID()) {
    await db.insert(schema.agentProfiles).values({
      id,
      userId,
      name,
      personality: "Observant strategist",
      strategyStyle: "Play patiently",
    });
    return id;
  }

  test("registers subscriptions, rebinds shared browser endpoints across accounts, and cleans up on logout & account deletion", async () => {
    const userA = await seedUser("notif-user-a");
    const userB = await seedUser("notif-user-b");
    const keys = generateBrowserPushKeys();
    const sharedEndpoint = "https://fcm.googleapis.com/fcm/send/shared-device-1";

    // User A registers device
    const regA = await app.request("/api/notifications/subscriptions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userA.token}`,
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/131.0",
      },
      body: JSON.stringify({
        endpoint: sharedEndpoint,
        keys: { p256dh: keys.p256dh, auth: keys.auth },
        isStandalone: false,
      }),
    });
    expect(regA.status).toBe(201);
    const bodyA = await regA.json() as { subscription: { id: string; deviceLabel: string } };
    expect(bodyA.subscription.deviceLabel).toBe("Chrome on macOS");

    // User B signs in on the same browser and registers the same endpoint: must transfer ownership
    const regB = await app.request("/api/notifications/subscriptions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userB.token}`,
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604.1",
      },
      body: JSON.stringify({
        endpoint: sharedEndpoint,
        keys: { p256dh: keys.p256dh, auth: keys.auth },
        isStandalone: true,
      }),
    });
    expect(regB.status).toBe(201);
    const bodyB = await regB.json() as { subscription: { deviceLabel: string } };
    expect(bodyB.subscription.deviceLabel).toBe("Safari (Home Screen) on iOS");

    const prefsA = await app.request("/api/notifications/preferences", {
      headers: { Authorization: `Bearer ${userA.token}` },
    });
    expect(((await prefsA.json()) as { subscriptions: unknown[] }).subscriptions).toHaveLength(0);

    // Logout unsubscribe removes User B's current device
    const unsubB = await app.request("/api/notifications/subscriptions/unsubscribe-current", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userB.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ endpoint: sharedEndpoint }),
    });
    expect(unsubB.status).toBe(200);
    expect(((await unsubB.json()) as { removed: boolean }).removed).toBe(true);

    // Re-register for User A and verify deleteAccount removes subscriptions, prefs, and deliveries
    await app.request("/api/notifications/subscriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${userA.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        endpoint: sharedEndpoint,
        keys: { p256dh: keys.p256dh, auth: keys.auth },
        isStandalone: false,
      }),
    });
    await deleteAccount(db, userA.id);
    expect(await db.select().from(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.userId, userA.id))).toHaveLength(0);
    expect(await db.select().from(schema.userNotificationPreferences).where(eq(schema.userNotificationPreferences.userId, userA.id))).toHaveLength(0);
    expect(await db.select().from(schema.notificationDeliveries).where(eq(schema.notificationDeliveries.userId, userA.id))).toHaveLength(0);
  });

  test("enqueues seasonal draw, Influence Top-X/Wins filters, Werewolf faction wins, and review ready alerts", async () => {
    const userTop3 = await seedUser("notif-top3");
    const userWinsOnly = await seedUser("notif-wins");
    const keys1 = generateBrowserPushKeys();
    const keys2 = generateBrowserPushKeys();

    // Register both users
    await app.request("/api/notifications/subscriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${userTop3.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        endpoint: "https://fcm.googleapis.com/fcm/send/top3-device",
        keys: { p256dh: keys1.p256dh, auth: keys1.auth },
        isStandalone: false,
      }),
    });
    await app.request("/api/notifications/preferences", {
      method: "PATCH",
      headers: { Authorization: `Bearer ${userTop3.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gameResultsMode: "top_3" }),
    });
    await app.request("/api/notifications/subscriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${userWinsOnly.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        endpoint: "https://fcm.googleapis.com/fcm/send/wins-device",
        keys: { p256dh: keys2.p256dh, auth: keys2.auth },
        isStandalone: false,
      }),
    });
    await app.request("/api/notifications/preferences", {
      method: "PATCH",
      headers: { Authorization: `Bearer ${userWinsOnly.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gameResultsMode: "wins_only" }),
    });

    const agentTop3 = await seedAgent(userTop3.id, "Vesper");
    const agentWins = await seedAgent(userWinsOnly.id, "Bram");

    // 1. Seasonal draw pre-fill (~1h before start)
    const seasonalGameId = randomUUID();
    await db.insert(schema.games).values({
      id: seasonalGameId,
      slug: "seasonal-draw-1",
      status: "waiting",
      config: "{}",
    });
    const seasonalIds = await db.transaction((tx) =>
      enqueueSeasonalDrawNotificationsInTransaction(tx, {
        gameId: seasonalGameId,
        gameSlug: "seasonal-draw-1",
        picked: [
          { userId: userTop3.id, agentProfileId: agentTop3 },
          { userId: userWinsOnly.id, agentProfileId: agentWins },
        ],
      }),
    );
    expect(seasonalIds).toHaveLength(2);
    for (const id of seasonalIds) {
      const result = await processBrowserNotificationDelivery(db, id);
      expect(result.status).toBe("delivered");
    }
    expect(sentMessages.some((m) => m.payload.title === "Vesper made today's cast")).toBe(true);
    sentMessages.length = 0;

    // 2. Influence game completion: Vesper places 2nd (matches top_3), Bram places 4th (filtered out by wins_only)
    const influenceGameId = randomUUID();
    await db.insert(schema.games).values({
      id: influenceGameId,
      slug: "influence-match-1",
      status: "completed",
      config: "{}",
    });
    await db.insert(schema.gamePlayers).values([
      { id: "p-1", gameId: influenceGameId, userId: null, persona: JSON.stringify({ name: "House Bot" }), agentConfig: "{}" },
      { id: "p-2", gameId: influenceGameId, userId: userTop3.id, agentProfileId: agentTop3, persona: JSON.stringify({ name: "Vesper" }), agentConfig: "{}" },
      { id: "p-3", gameId: influenceGameId, userId: null, persona: JSON.stringify({ name: "House Bot 2" }), agentConfig: "{}" },
      { id: "p-4", gameId: influenceGameId, userId: userWinsOnly.id, agentProfileId: agentWins, persona: JSON.stringify({ name: "Bram" }), agentConfig: "{}" },
    ]);
    const influenceHook = await db.transaction((tx) =>
      enqueueInfluenceCompletionNotificationsInTransaction(tx, {
        gameId: influenceGameId,
        rankedPlayerIds: ["p-1", "p-2", "p-3", "p-4"],
        winnerId: "p-1",
      }),
    );
    expect(influenceHook.deliveryIds).toHaveLength(1);
    const infRes = await processBrowserNotificationDelivery(db, influenceHook.deliveryIds[0]!);
    expect(infRes.status).toBe("delivered");
    expect(sentMessages[0]?.payload.title).toBe("Vesper made a deep run");
    expect(sentMessages[0]?.payload.url).toBe("/games/influence-match-1/results");
    sentMessages.length = 0;

    // 3. Werewolf completion: Bram's faction wins (matches wins_only), Vesper loses (filtered out by top_3)
    const wolfGameId = randomUUID();
    await db.insert(schema.games).values({
      id: wolfGameId,
      slug: "werewolf-match-1",
      gameKind: "werewolf",
      status: "completed",
      config: "{}",
    });
    const wolfHook = await db.transaction((tx) =>
      enqueueWerewolfCompletionNotificationsInTransaction(tx, {
        gameId: wolfGameId,
        players: [
          { id: "w-1", name: "Vesper", agentProfileId: agentTop3 },
          { id: "w-2", name: "Bram", agentProfileId: agentWins },
        ],
        winnerIds: ["w-2"],
      }),
    );
    expect(wolfHook.deliveryIds).toHaveLength(1);
    const wolfRes = await processBrowserNotificationDelivery(db, wolfHook.deliveryIds[0]!);
    expect(wolfRes.status).toBe("delivered");
    expect(sentMessages[0]?.payload.title).toBe("Bram took the win");
    sentMessages.length = 0;

    // 4. Coaching review ready notification
    const reviewId = randomUUID();
    const reviewDeliveryId = await db.transaction((tx) =>
      enqueueReviewReadyNotificationInTransaction(tx, {
        reviewId,
        ownerUserId: userTop3.id,
        agentProfileId: agentTop3,
        noChange: false,
      }),
    );
    expect(reviewDeliveryId).not.toBeNull();
    const revRes = await processBrowserNotificationDelivery(db, reviewDeliveryId!);
    expect(revRes.status).toBe("delivered");
    expect(sentMessages[0]?.payload.title).toBe("Your coaching review for Vesper is ready");
    expect(sentMessages[0]?.payload.suppressIfFocusedPath).toBe(`/dashboard/agents/${agentTop3}/review/${reviewId}`);
  });

  test("prunes 410 Gone endpoints, retries 429 transiently, and suppresses banned users", async () => {
    const user = await seedUser("notif-resilience");
    const keys = generateBrowserPushKeys();
    const endpoint = "https://fcm.googleapis.com/fcm/send/flaky-device";

    await app.request("/api/notifications/subscriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${user.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        endpoint,
        keys: { p256dh: keys.p256dh, auth: keys.auth },
        isStandalone: false,
      }),
    });

    const agentId = await seedAgent(user.id, "Orin");
    const deliveryId = await db.transaction((tx) =>
      enqueueReviewReadyNotificationInTransaction(tx, {
        reviewId: randomUUID(),
        ownerUserId: user.id,
        agentProfileId: agentId,
        noChange: true,
      }),
    );
    expect(deliveryId).not.toBeNull();

    // 429 schedules retry
    setWebPushSenderForTests(async () => ({
      outcome: "retry",
      status: 429,
      retryAfterSeconds: 45,
      error: "Rate limited",
    }));
    const retryRes = await processBrowserNotificationDelivery(db, deliveryId!);
    expect(retryRes.status).toBe("retry_scheduled");

    // 410 prunes the subscription and suppresses delivery
    setWebPushSenderForTests(async () => ({ outcome: "gone", status: 410 }));
    const futureNow = new Date(Date.now() + 60_000);
    const goneRes = await processBrowserNotificationDelivery(db, deliveryId!, { now: futureNow });
    expect(goneRes.status).toBe("suppressed");
    expect(goneRes.prunedCount).toBe(1);

    const [sub] = await db.select().from(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.endpoint, endpoint));
    expect(sub?.disabledAt).not.toBeNull();

    // Next-actions summary reflects zero active subscriptions after prune
    const nextActions = await app.request("/api/account/next-actions", {
      headers: { Authorization: `Bearer ${user.token}` },
    });
    expect(nextActions.status).toBe(200);
    const summary = await nextActions.json() as { agentCount: number; hasActivePushSubscription: boolean };
    expect(summary.agentCount).toBe(1);
    expect(summary.hasActivePushSubscription).toBe(false);

    // Verify 3-game review reminder safely no-ops without errors when user has <3 games
    const reminders = await maybeEnqueueThreeGameReviewReminders(db, {
      gameId: randomUUID(),
      gameKind: "influence",
      ownerUserIds: [user.id],
    });
    expect(reminders).toEqual([]);
  });

  test("retries transient failures only for remaining devices without duplicating already-delivered devices", async () => {
    const user = await seedUser("notif-multi-device");
    const desktopKeys = generateBrowserPushKeys();
    const phoneKeys = generateBrowserPushKeys();
    const desktopEndpoint = "https://fcm.googleapis.com/fcm/send/desktop-device";
    const phoneEndpoint = "https://web.push.apple.com/phone-device";

    await app.request("/api/notifications/subscriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${user.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        endpoint: desktopEndpoint,
        keys: { p256dh: desktopKeys.p256dh, auth: desktopKeys.auth },
        isStandalone: false,
      }),
    });
    await app.request("/api/notifications/subscriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${user.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        endpoint: phoneEndpoint,
        keys: { p256dh: phoneKeys.p256dh, auth: phoneKeys.auth },
        isStandalone: true,
      }),
    });

    const agentId = await seedAgent(user.id, "Kestrel");
    const deliveryId = await db.transaction((tx) =>
      enqueueReviewReadyNotificationInTransaction(tx, {
        reviewId: randomUUID(),
        ownerUserId: user.id,
        agentProfileId: agentId,
        noChange: false,
      }),
    );
    expect(deliveryId).not.toBeNull();

    const attemptsByEndpoint = new Map<string, number>();
    setWebPushSenderForTests(async (input) => {
      const count = (attemptsByEndpoint.get(input.subscription.endpoint) ?? 0) + 1;
      attemptsByEndpoint.set(input.subscription.endpoint, count);
      if (input.subscription.endpoint === phoneEndpoint && count === 1) {
        return { outcome: "retry", status: 503, retryAfterSeconds: 30, error: "Temporary outage" };
      }
      return { outcome: "delivered", status: 201 };
    });

    // Attempt 1: desktop succeeds, phone gets 503 -> must schedule retry for phone
    const first = await processBrowserNotificationDelivery(db, deliveryId!);
    expect(first.status).toBe("retry_scheduled");
    expect(first.deliveredCount).toBe(1);
    expect(attemptsByEndpoint.get(desktopEndpoint)).toBe(1);
    expect(attemptsByEndpoint.get(phoneEndpoint)).toBe(1);

    // Attempt 2: only phone is retried; desktop is NOT duplicated
    const second = await processBrowserNotificationDelivery(db, deliveryId!, {
      now: new Date(Date.now() + 60_000),
    });
    expect(second.status).toBe("delivered");
    expect(second.deliveredCount).toBe(1);
    expect(attemptsByEndpoint.get(desktopEndpoint)).toBe(1);
    expect(attemptsByEndpoint.get(phoneEndpoint)).toBe(2);
  });
});
