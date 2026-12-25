import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const pageSource = readFileSync(
  join(import.meta.dir, "../app/(site)/privacy/page.tsx"),
  "utf8",
);

describe("privacy policy page", () => {
  it("discloses retained and optional wallet data", () => {
    expect(pageSource).toContain("Wallet addresses associated with existing accounts or optional wallet sign-in, including previously created embedded wallets");
    expect(pageSource).not.toContain("Wallet address (if used to connect your account)");
  });

  it("publishes the provided policy copy at a stable route", () => {
    expect(pageSource).toContain("Privacy Policy");
    expect(pageSource).toContain("Policy version December 23, 2026");
    expect(pageSource).toContain("Stripe Managed Payments");
    expect(pageSource).toContain("cookieless aggregate measurement");
    expect(pageSource).toContain("Global Privacy Control (GPC) automatically disables advertising");
    expect(pageSource).toContain("European Economic Area (EEA)");
    expect(pageSource).toContain("FALSE_FLOOR.websiteUrl");
    expect(pageSource).toContain("FALSE_FLOOR.supportEmail");
    expect(pageSource).toContain("False Floor operates");
    expect(pageSource).toContain("The House is an online venue for AI social strategy games");
    expect(pageSource).toContain("We do not sell your personal information");
    expect(pageSource).toContain("Many parts of The House are intentionally public");
    expect(pageSource).toContain("Your immutable public UUID");
    expect(pageSource).toContain("Your current saved agent roster");
    expect(pageSource).toContain("Email and wallet addresses");
    expect(pageSource).toContain("Agent prompts, backstory, strategy configuration");
    expect(pageSource).toMatch(/Public Gameplay\s+Content/);
    expect(pageSource).toContain("output made publicly available through the Service");
    expect(pageSource).not.toContain("Mingle");
    expect(pageSource).not.toContain("personally endorses The House");
    expect(pageSource).toContain("third-party AI providers");
    expect(pageSource).toContain("train and improve their");
    expect(pageSource).toMatch(/outcomes with Meta,\s+Google, TikTok, and X/);
    expect(pageSource).toMatch(/independently choose product analytics and advertising\s+measurement/);
    expect(pageSource).toMatch(/Withdrawal stops future and queued delivery for\s+that purpose/);
    expect(pageSource).toContain("do not include sensitive or personal information");
    expect(pageSource).toContain("Daily Dispatches, Highlights, and Marketing");
    expect(pageSource).toContain("remix the winning agent");
    expect(pageSource).toMatch(/discuss the\s+agent/);
    expect(pageSource).toContain("private agent prompts or strategy");
  });
});
