import { createHash } from "node:crypto";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { PLAYER_VOICES } from "@influence/engine/voice-catalog";
import { type DrizzleDB, schema } from "../db/index.js";
import { requireAuth, type AuthEnv } from "../middleware/auth.js";
import { createAgentProfileRoutes } from "../routes/agent-profiles.js";
import { createAnonymousAgentCreationRoutes } from "../routes/anonymous-agent-creation.js";
import { createAuthRoutes } from "../routes/auth.js";
import { createNotificationRoutes } from "../routes/notifications.js";
import { createOwnerLearningRoutes } from "../routes/owner-learning.js";
import { createProductionUpgradeRoutes } from "../routes/production-upgrade.js";
import { createProfileRoutes } from "../routes/profile.js";
import { createProviderModelRoutes } from "../routes/provider-models.js";
import { runAccountText } from "../services/account-text-usage.js";
import { storeBinary } from "../services/payload-storage.js";
import { voiceSampleId } from "../services/voice-samples.js";
import { buildSilentMp3Bytes } from "./test-audio.js";

const profile = {
  name: "Mira Vale",
  personaKey: "diplomat",
  gender: "female" as const,
  personality: "A warm diplomat who keeps receipts.",
  backstory: "An exiled ambassador.",
  strategyStyle: "Build trust at the risk of waiting too long.",
  performanceInstructions: "Quiet gestures.",
  visualDesign: "A blue coat.",
  werewolfStrategyStyle: "Test claims as village; bluff consistently as wolf.",
  introQuips: ["Trust takes time.", "I keep receipts.", "We can talk."],
};
const response = {
  id: "deterministic-preview",
  object: "chat.completion" as const,
  created: 0,
  model: "gpt-5.6-luna",
  choices: [],
  usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
};

/** Use local account, allowance, draft and dashboard routes with deterministic creation and media. */
export async function createPublicCreatorApp(db: DrizzleDB) {
  const audio = await storeBinary(buildSilentMp3Bytes());
  await db.insert(schema.voiceSamples).values(
    PLAYER_VOICES.map(({ id }) => ({ id: voiceSampleId(id), audio, status: "ready" })),
  );
  const app = new Hono<AuthEnv>();
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.get("/api/seasons", (c) =>
    c.json({
      seasons: [
        {
          id: "03d98fa2-51b7-452e-a05c-ffe4b908673d",
          slug: "season-1-3588af22",
          name: "Season 1",
          status: "active",
          ratedPool: "free",
          admissionStartsAt: null,
          admissionClosesAt: null,
          finalizedAt: null,
        },
      ],
    }),
  );
  app.route(
    "/",
    createAuthRoutes(db, {
      verifySignupHuman: async token => createHash("sha256").update(token).digest("hex"),
      checkModerationAvailable: async () => true,
      managedAuthMode: "full",
      compatibilityBridgeEnabled: false,
      isInviteRequired: async () => false,
      clerkVerifier: {
        provider: "clerk",
        verify: async (token) =>
          token === "clerk:ui-new"
            ? {
                status: "verified",
                evidence: {
                  provider: "clerk",
                  subject: "public-creator-new",
                  owner: {
                    kind: "email",
                    normalizedEmail: "ui-new+e2e@example.test",
                  },
                  productWalletAddress: null,
                },
              }
            : { status: "invalid" },
      },
    }),
  );
  app.route("/", createProfileRoutes(db, { moderatePublicIdentity: async () => ({ status: "allowed" }) }));
  app.route(
    "/",
    createAnonymousAgentCreationRoutes(
      db,
      async (_input, _signal, attempt) => {
        await attempt(async () => response);
        return {
          reply: "Mira builds trust, but may hesitate to act. Does she feel right?",
          profile,
        };
      },
      {
        verifyAnonymousHuman: async (token) =>
          createHash("sha256").update(token).digest("hex"),
        generateVisualDesign: async () => ({
          visualDesign: "A cobalt coat and gold rings.",
        }),
      },
    ),
  );
  app.post(
    "/api/agent-profiles/creation-turn",
    requireAuth(db),
    async (c) =>
      c.json(
        await runAccountText(
          db,
          {
            userId: c.get("user").id,
            requestKey: c.req.header("Idempotency-Key")!,
            kind: "creation_assistant",
            model: response.model,
            payload: await c.req.json(),
          },
          async (attempt) => {
            await attempt(async () => response);
            return {
              action: "clarify",
              reply: "Your account is ready. We can keep shaping Mira.",
              profile: null,
              updatedFields: [],
            };
          },
        ),
      ),
  );

  // Submit and observe the same fixture image through both status transports.
  const images = new Map<string, ReturnType<typeof readyImage>>();
  const imageKey = (owner: string, id: string) => `${owner}:${id}`;
  app.post("/api/agent-profiles/visual-reference", requireAuth(db), async (c) => {
    const body = await c.req.json<{ requestId?: string }>();
    const requestId = body.requestId?.trim() || crypto.randomUUID();
    images.set(imageKey(c.get("user").id, requestId), readyImage(requestId));
    return c.json({ requestId, status: "queued" }, 202);
  });
  const statusPath = "/api/agent-profiles/visual-references/:requestId";
  app.get(statusPath, requireAuth(db), (c) => {
    const image = images.get(imageKey(c.get("user").id, c.req.param("requestId")));
    return image ? c.json(image) : c.json({ error: "Image request not found" }, 404);
  });
  app.get(`${statusPath}/events`, requireAuth(db), (c) => {
    const image = images.get(imageKey(c.get("user").id, c.req.param("requestId")));
    if (!image) return c.json({ error: "Image request not found" }, 404);
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({ event: "status", data: JSON.stringify(image) });
    });
  });

  app.route("/", createAgentProfileRoutes(db));
  app.route("/", createNotificationRoutes(db));
  app.route("/", createProductionUpgradeRoutes(db));
  app.route("/", createOwnerLearningRoutes(db, { generationEnabled: false }));
  app.route("/", createProviderModelRoutes(db, {}, { listModelIds: async () => [] }));
  return app;
}

function readyImage(requestId: string) {
  return {
    status: "ready",
    stage: "complete",
    error: null,
    errorCode: null,
    retryable: false,
    createdAt: new Date().toISOString(),
    result: {
      requestId,
      fullBodyReferenceUrl: "/avatars/personas/full-body-v1/diplomat.webp",
      width: 1024,
      height: 1536,
      avatarUrl: "/avatars/personas/full-body-v1/diplomat.webp",
      portraitCrop: null,
      cropWarning: null,
    },
  };
}
