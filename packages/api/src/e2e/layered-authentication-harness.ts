import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { createAdminRoutes } from "../routes/admin.js";
import { hashAccountEmail } from "../lib/verified-email.js";
import path from "node:path";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  createIsolatedTestDb,
  destroyIsolatedTestDb,
} from "./test-db.js";
import { createSessionToken } from "../middleware/auth.js";
import { createAuthRoutes } from "../routes/auth.js";
import { createCampaignAttributionRoutes } from "../routes/campaign-attribution.js";
import { createMcpOAuthRoutes } from "../routes/mcp-oauth.js";
import { createProfileRoutes } from "../routes/profile.js";
import type {
  ClerkAuthenticationProviderVerifier,
  ProviderVerificationResult,
} from "../services/authentication-providers.js";
import { observeHarnessSignals } from "./harness-signals.js";
import { cleanupE2eResources } from "./cleanup.js";
import {
  CURRENT_PRIVACY_VERSION,
  CURRENT_TERMS_VERSION,
  recordCurrentLegalAcceptance,
} from "../services/legal-acceptance.js";

const WORKSPACE_ROOT = path.resolve(import.meta.dir, "../../../..");
const JWT_SECRET = "layered-authentication-e2e-jwt-secret";
const EMBEDDED_WALLET = "0x1111111111111111111111111111111111111111";
const EXTERNAL_WALLET = "0x2222222222222222222222222222222222222222";
const UI_EMBEDDED_WALLET = "0x4444444444444444444444444444444444444444";

interface LayeredAuthHarness {
  apiUrl: string;
  webUrl: string;
  legalVersions: {
    termsVersion: string;
    privacyVersion: string;
  };
  tokens: {
    newManaged: string;
    existingEmailManaged: string;
    walletManaged: string;
    reverseManaged: string;
    providerOutage: string;
    existingPrivy: string;
    reversePrivy: string;
    walletPrivyFresh: string;
    walletPrivyExpired: string;
    uiExistingPrivy: string;
    uiNewPrivy: string;
    uiExistingOnlyPrivy: string;
    uiDisabledPrivy: string;
    uiOutagePrivy: string;
    uiReversePrivy: string;
    uiWalletPrivyFresh: string;
    uiWalletPrivyExpired: string;
  };
  users: {
    existingEmail: string;
    walletOwner: string;
    reverseOwner: string;
  };
  sessions: {
    existingEmail: string;
    walletOwner: string;
    walletless: string;
    uiWalletOwner: string;
    accountOperator: string;
    accountRoleManager: string;
  };
}

let apiServer: ReturnType<typeof Bun.serve> | null = null;
let webProcess: Bun.Subprocess | null = null;
let isolatedDatabaseUrl: string | null = null;
let stopping = false;

async function main(): Promise<void> {
  const signals = observeHarnessSignals();
  let requestedShutdown: Promise<void> | null = null;
  try {
  process.env.JWT_SECRET = JWT_SECRET;
  process.env.MANAGED_AUTH_MODE = "full";
  process.env.PRIVY_COMPATIBILITY_BRIDGE_ENABLED = "false";

  const { db, databaseUrl } = await createIsolatedTestDb({ signal: signals.signal });
  isolatedDatabaseUrl = databaseUrl;
  signals.onRequest(() => { requestedShutdown ??= shutdown(); });
  if (signals.requested()) return;
  const fixture = await seedFixture(db);
  if (signals.requested()) return;
  const webPort = randomPort();
  const apiPort = randomPort();
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  const webUrl = `http://localhost:${webPort}`;
  process.env.MCP_OAUTH_RESOURCE_URI = `${apiUrl}/mcp`;
  process.env.WEB_BASE_URL = webUrl;
  process.env.INFLUENCE_MCP_INTROSPECTION_SECRET =
    "layered-authentication-e2e-introspection";

  const clerkVerifier = createInjectedClerkVerifier();
  const authDependencies = {
    managedAuthMode: "full" as const,
    managedRateLimits: {
      preVerification: 500,
      postVerification: 500,
      windowMs: 60_000,
    },
    clerkVerifier,
    verifySignupHuman: async (token: string) => createHash("sha256").update(token).digest("hex"),
    checkModerationAvailable: async () => true,
    compatibilityBridgeEnabled: false,
    verifyPrivyToken: verifyInjectedPrivyToken,
    getPrivyUser: loadInjectedPrivyUser,
  };
  const app = new Hono();
  app.use("*", cors({
    origin: webUrl,
    credentials: true,
    allowHeaders: ["Content-Type", "Authorization", "x-correlation-id"],
    allowMethods: ["GET", "POST", "PATCH", "OPTIONS"],
  }));
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.route("/", createAuthRoutes(db, authDependencies));
  app.route("/", createCampaignAttributionRoutes(db));
  app.route("/", createMcpOAuthRoutes(db));
  app.route("/", createProfileRoutes(db, { moderatePublicIdentity: async () => ({ status: "allowed" }) }));
  app.route("/", createAdminRoutes(db));

  const existingOnly = new Hono();
  existingOnly.route("/", createAuthRoutes(db, {
    ...authDependencies,
    managedAuthMode: "existing-only",
  }));
  app.route("/e2e/existing-only", existingOnly);

  const disabled = new Hono();
  disabled.route("/", createAuthRoutes(db, {
    ...authDependencies,
    managedAuthMode: "disabled",
  }));
  app.route("/e2e/disabled", disabled);

  apiServer = Bun.serve({
    hostname: "127.0.0.1",
    port: apiPort,
    fetch: app.fetch,
  });
  webProcess = Bun.spawn(
    ["bun", "run", "dev", "--hostname", "127.0.0.1"],
    {
      cwd: path.join(WORKSPACE_ROOT, "packages/web"),
      env: {
        ...process.env,
        NODE_ENV: "development",
        PORT: String(webPort),
        API_URL: "",
        API_BACKEND_URL: apiUrl,
        NEXT_PUBLIC_API_URL: "",
        PRIVY_APP_ID: "e2e-test-privy-app-id-001",
        NEXT_PUBLIC_PRIVY_APP_ID: "e2e-test-privy-app-id-001",
        NEXT_PUBLIC_E2E_AUTH: "true",
        NEXT_PUBLIC_E2E_LAYERED_AUTH: "true",
        NEXT_PUBLIC_TURNSTILE_SITE_KEY: "fixture-site-key",
        MANAGED_AUTH_MODE: "full",
        CLERK_PUBLISHABLE_KEY: "pk_test_layered_auth_e2e",
        NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_layered_auth_e2e",
      },
      stdout: "ignore",
      stderr: "inherit",
    },
  );
  await waitForHealth(`${webUrl}/health`, 60_000, signals.signal);
  if (signals.requested()) return;

  const harness: LayeredAuthHarness = {
    apiUrl,
    webUrl,
    legalVersions: {
      termsVersion: CURRENT_TERMS_VERSION,
      privacyVersion: CURRENT_PRIVACY_VERSION,
    },
    tokens: {
      newManaged: "clerk:new",
      existingEmailManaged: "clerk:existing-email",
      walletManaged: "clerk:wallet",
      reverseManaged: "clerk:reverse",
      providerOutage: "clerk:outage",
      existingPrivy: "privy:existing",
      reversePrivy: "privy:reverse",
      walletPrivyFresh: "privy:wallet:fresh",
      walletPrivyExpired: "privy:wallet:expired",
      uiExistingPrivy: "privy:ui-existing",
      uiNewPrivy: "privy:ui-new",
      uiExistingOnlyPrivy: "privy:ui-existing-only",
      uiDisabledPrivy: "privy:ui-disabled",
      uiOutagePrivy: "privy:ui-outage",
      uiReversePrivy: "privy:ui-reverse",
      uiWalletPrivyFresh: "privy:ui-wallet:fresh",
      uiWalletPrivyExpired: "privy:ui-wallet:expired",
    },
    users: fixture.users,
    sessions: fixture.sessions,
  };
  console.log(`E2E_LAYERED_AUTH_READY ${JSON.stringify(harness)}`);

  await signals.received;
  } finally {
    signals.dispose();
    await (requestedShutdown ?? shutdown());
  }
}

async function seedFixture(db: DrizzleDB): Promise<{
  users: LayeredAuthHarness["users"];
  sessions: LayeredAuthHarness["sessions"];
}> {
  const existingEmail = "e2e-existing-privy-email";
  const accountOperator = "e2e-account-operator";
  const accountRoleManager = "e2e-account-role-manager";
  await db.insert(schema.users).values([
    { id: accountOperator, displayName: "Account operator", handle: "fixture-operator", createdAt: "2026-01-01T00:00:00.000Z" },
    { id: accountRoleManager, displayName: "Account role manager", handle: "fixture-role-manager", createdAt: "2026-02-01T00:00:00.000Z" },
    { id: "e2e-support-target", displayName: "A Long Profile Name For Mobile Confirmation Proof",
      handle: "fixture-support-target", createdAt: "2026-03-01T00:00:00.000Z", legacyEmailHash: hashAccountEmail("support-target@example.test") },
  ]);
  await db.insert(schema.verifiedEmailClaims).values({
    emailHash: hashAccountEmail("support-target@example.test"), userId: "e2e-support-target", state: "active",
  });
  await db.insert(schema.authenticationCredentials).values({
    userId: "e2e-support-target", provider: "privy", providerSubject: "did:privy:e2e-support-target",
  });
  const [admin] = await db.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.name, "admin"));
  const [sysop] = await db.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.name, "sysop"));
  await db.insert(schema.userRoles).values([
    { userId: accountOperator, roleId: admin!.id },
    { userId: accountRoleManager, roleId: sysop!.id },
  ]);
  await recordCurrentLegalAcceptance(db, accountOperator, "existing_account", "0123456789abcdef0123456789abcdef01234567");
  await recordCurrentLegalAcceptance(db, accountRoleManager, "existing_account", "0123456789abcdef0123456789abcdef01234567");
  const walletOwner = "e2e-existing-wallet-owner";
  const reverseOwner = "e2e-password-reverse-owner";
  const walletless = "e2e-walletless-oauth-owner";
  const uiExistingEmail = "e2e-ui-existing-privy-email";
  const uiWalletOwner = "e2e-ui-wallet-owner";
  const uiReverseOwner = "e2e-ui-password-reverse-owner";

  await db.insert(schema.users).values([
    {
      id: existingEmail,
      legacyEmailHash: hashAccountEmail("existing@example.test"),
      walletAddress: EMBEDDED_WALLET,
      displayName: "Existing Privy Email",
      handle: "e2e-existing-email",
    },
    {
      id: walletOwner,
      walletAddress: "0x3333333333333333333333333333333333333333",
      displayName: "Existing Wallet Owner",
      handle: "e2e-wallet-owner",
    },
    {
      id: reverseOwner,
      legacyEmailHash: hashAccountEmail("reverse@example.test"),
      displayName: "Password First",
      handle: "e2e-reverse-owner",
    },
    {
      id: walletless,
      legacyEmailHash: hashAccountEmail("walletless@example.test"),
      displayName: "Walletless OAuth User",
      handle: "e2e-walletless",
    },
    {
      id: uiExistingEmail,
      legacyEmailHash: hashAccountEmail("ui-existing@example.test"),
      walletAddress: UI_EMBEDDED_WALLET,
      displayName: "UI Existing Privy Email",
      handle: "e2e-ui-existing",
    },
    {
      id: uiWalletOwner,
      walletAddress: "0x5555555555555555555555555555555555555555",
      displayName: "UI Existing Wallet Owner",
      handle: "e2e-ui-wallet",
    },
    {
      id: uiReverseOwner,
      legacyEmailHash: hashAccountEmail("ui-reverse@example.test"),
      displayName: "UI Password First",
      handle: "e2e-ui-reverse",
    },
  ]);
  await db.insert(schema.authenticationCredentials).values([
    {
      userId: existingEmail,
      provider: "privy",
      providerSubject: "did:privy:existing",
    },
    {
      userId: walletOwner,
      provider: "privy",
      providerSubject: "did:privy:wallet",
    },
    {
      userId: reverseOwner,
      provider: "clerk",
      providerSubject: "clerk-reverse",
    },
    {
      userId: walletless,
      provider: "clerk",
      providerSubject: "clerk-walletless-oauth",
    },
    {
      userId: uiExistingEmail,
      provider: "privy",
      providerSubject: "did:privy:ui-existing",
    },
    {
      userId: uiWalletOwner,
      provider: "privy",
      providerSubject: "did:privy:ui-wallet",
    },
    {
      userId: uiReverseOwner,
      provider: "clerk",
      providerSubject: "clerk-ui-reverse",
    },
  ]);
  await db.insert(schema.verifiedEmailClaims).values([
    {
      emailHash: hashAccountEmail("existing@example.test"),
      userId: existingEmail,
      state: "active",
    },
    {
      emailHash: hashAccountEmail("reverse@example.test"),
      userId: reverseOwner,
      state: "active",
    },
    {
      emailHash: hashAccountEmail("ui-existing@example.test"),
      userId: uiExistingEmail,
      state: "active",
    },
    {
      emailHash: hashAccountEmail("ui-reverse@example.test"),
      userId: uiReverseOwner,
      state: "active",
    },
  ]);
  await recordCurrentLegalAcceptance(
    db,
    uiWalletOwner,
    "existing_account",
    "0123456789abcdef0123456789abcdef01234567",
  );

  return {
    users: { existingEmail, walletOwner, reverseOwner },
    sessions: {
      existingEmail: await createSessionToken(existingEmail),
      walletOwner: await createSessionToken(walletOwner),
      walletless: await createSessionToken(walletless),
      uiWalletOwner: await createSessionToken(uiWalletOwner),
      accountOperator: await createSessionToken(accountOperator),
      accountRoleManager: await createSessionToken(accountRoleManager),
    },
  };
}

function createInjectedClerkVerifier(): ClerkAuthenticationProviderVerifier {
  return {
    provider: "clerk",
    async verify(token): Promise<ProviderVerificationResult> {
      switch (token) {
        case "clerk:new":
          return verifiedClerk("clerk-new", "new+e2e@example.test");
        case "clerk:existing-email":
          return verifiedClerk("clerk-existing-email", "existing@example.test");
        case "clerk:wallet":
          return verifiedClerk("clerk-wallet", "wallet@example.test");
        case "clerk:reverse":
          return verifiedClerk("clerk-reverse", "reverse@example.test");
        case "clerk:outage":
          return { status: "profile_unavailable" };
        case "clerk:ui-new":
          return verifiedClerk("clerk-ui-new", "ui-new+e2e@example.test");
        case "clerk:ui-signin-new":
          return verifiedClerk(
            "clerk-ui-signin-new",
            "ui-signin-new+e2e@example.test",
          );
        case "clerk:ui-existing":
          return verifiedClerk(
            "clerk-ui-existing",
            "ui-existing@example.test",
          );
        case "clerk:ui-wallet":
          return verifiedClerk("clerk-ui-wallet", "ui-wallet@example.test");
        case "clerk:ui-reverse":
          return verifiedClerk("clerk-ui-reverse", "ui-reverse@example.test");
        case "clerk:ui-outage":
          return { status: "profile_unavailable" };
        default:
          return { status: "invalid" };
      }
    },
  };
}

function verifiedClerk(
  subject: string,
  normalizedEmail: string,
): ProviderVerificationResult {
  return {
    status: "verified",
    evidence: {
      provider: "clerk",
      subject,
      owner: { kind: "email", normalizedEmail },
      productWalletAddress: null,
    },
  };
}

async function verifyInjectedPrivyToken(token: string): Promise<string | null> {
  switch (token) {
    case "privy:existing":
      return "did:privy:existing";
    case "privy:reverse":
      return "did:privy:reverse";
    case "privy:wallet:fresh":
      return "did:privy:wallet";
    case "privy:ui-existing":
      return "did:privy:ui-existing";
    case "privy:ui-new":
      return "did:privy:ui-new";
    case "privy:ui-existing-only":
      return "did:privy:ui-existing-only";
    case "privy:ui-disabled":
      return "did:privy:ui-disabled";
    case "privy:ui-outage":
      return "did:privy:ui-outage";
    case "privy:ui-reverse":
      return "did:privy:ui-reverse";
    case "privy:ui-wallet:fresh":
      return "did:privy:ui-wallet";
    default:
      return null;
  }
}

type InjectedLinkedAccount =
  | ReturnType<typeof emailAccount>
  | ReturnType<typeof embeddedWallet>
  | ReturnType<typeof externalWallet>;

const linkedAccountsBySubject: Record<
  string,
  () => InjectedLinkedAccount[]
> = {
  "did:privy:existing": () => [
    emailAccount("existing@example.test"),
    embeddedWallet(EMBEDDED_WALLET),
  ],
  "did:privy:ui-existing": () => [
    emailAccount("ui-existing@example.test"),
    embeddedWallet(UI_EMBEDDED_WALLET),
  ],
  "did:privy:ui-new": () => [
    emailAccount("ui-privy-new+e2e@example.test"),
    embeddedWallet("0x6666666666666666666666666666666666666666"),
  ],
  "did:privy:ui-existing-only": () => [
    emailAccount("ui-privy-existing-only+e2e@example.test"),
    embeddedWallet("0x8888888888888888888888888888888888888888"),
  ],
  "did:privy:ui-disabled": () => [
    emailAccount("ui-privy-disabled+e2e@example.test"),
    embeddedWallet("0x7777777777777777777777777777777777777777"),
  ],
  "did:privy:reverse": () => [emailAccount("reverse@example.test")],
  "did:privy:ui-reverse": () => [emailAccount("ui-reverse@example.test")],
  "did:privy:ui-wallet": () => [
    embeddedWallet("0x5555555555555555555555555555555555555555"),
    externalWallet(EXTERNAL_WALLET),
  ],
  "did:privy:wallet": () => [
    embeddedWallet("0x3333333333333333333333333333333333333333"),
    externalWallet(EXTERNAL_WALLET),
  ],
};

async function loadInjectedPrivyUser(subject: string) {
  if (subject === "did:privy:ui-outage") {
    throw new Error("Injected Privy profile outage");
  }
  const linkedAccounts = (
    linkedAccountsBySubject[subject]
    ?? linkedAccountsBySubject["did:privy:wallet"]!
  )();
  return {
    id: subject,
    createdAt: new Date(),
    isGuest: false,
    customMetadata: {},
    linkedAccounts,
  };
}

function emailAccount(address: string) {
  return {
    type: "email" as const,
    address,
    verifiedAt: new Date(),
    firstVerifiedAt: new Date(),
    latestVerifiedAt: new Date(),
  };
}

function embeddedWallet(address: string) {
  return {
    type: "wallet" as const,
    address,
    chainType: "ethereum" as const,
    walletClientType: "privy",
    verifiedAt: new Date(),
    firstVerifiedAt: new Date(),
    latestVerifiedAt: new Date(),
  };
}

function externalWallet(address: string) {
  return {
    type: "wallet" as const,
    address,
    chainType: "ethereum" as const,
    walletClientType: "metamask",
    verifiedAt: new Date(),
    firstVerifiedAt: new Date(),
    latestVerifiedAt: new Date(),
  };
}

function randomPort(): number {
  return 10_000 + Math.floor(Math.random() * 50_000);
}

async function waitForHealth(
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      if (signal?.aborted) throw new Error(`Startup aborted while waiting for ${url}`);
      const remainingMs = timeoutMs - (Date.now() - startedAt);
      const requestTimeout = AbortSignal.timeout(Math.max(1, Math.min(1_000, remainingMs)));
      const response = await fetch(url, {
        signal: signal ? AbortSignal.any([signal, requestTimeout]) : requestTimeout,
      });
      if (response.ok) return;
    } catch (error) {
      if (signal?.aborted) throw error;
      // Process is still starting.
    }
    await Bun.sleep(250);
  }
  throw new Error(`Web harness did not start at ${url}`);
}

async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await cleanupE2eResources([
    ["web", async () => {
      if (!webProcess) return;
      const processToStop = webProcess;
      processToStop.kill("SIGTERM");
      await Promise.race([processToStop.exited, Bun.sleep(5_000)]);
      if (processToStop.exitCode === null) {
        processToStop.kill("SIGKILL");
        await processToStop.exited;
      }
      webProcess = null;
    }],
    ["api", () => {
      apiServer?.stop(true);
      apiServer = null;
    }],
    ["database", async () => {
      if (!isolatedDatabaseUrl) return;
      await destroyIsolatedTestDb(isolatedDatabaseUrl);
      isolatedDatabaseUrl = null;
    }],
  ]);
}

void main().catch(async (error) => {
  console.error("Layered authentication E2E harness failed:", error);
  await shutdown();
  process.exitCode = 1;
});
