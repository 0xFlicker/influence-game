import { describe, expect, test } from "bun:test";
import {
  CREDIT_BILLING_MODES,
  CREDIT_HOLD_STATES,
  CREDIT_LEDGER_ENTRY_TYPES,
  CREDIT_OPERATION_KINDS,
  CREDIT_TIERS,
  FARGATE_RENDER_USD_PER_HOUR,
  MICROUSD_PER_CREDIT,
  MICROUSD_PER_MILLICREDIT,
  MILLICREDITS_PER_CREDIT,
  PRO_VIEWER_MIN_BILLABLE_MILLICREDITS,
  S3_EGRESS_USD_PER_GB,
  STUDIO_SESSION_ID_HEADER,
  computeRenderCostMicrousd,
  decodeCreditQuote,
  decodeStudioSessionSpendSummary,
  emptyStudioSessionSpendSummary,
  formatCredits,
  formatUsdFromMicrousd,
  isCreditBillingMode,
  isCreditHoldState,
  isCreditLedgerEntryType,
  isCreditOperationKind,
  isCreditTier,
  isValidStudioSessionId,
  microusdToMillicredits,
  millicreditsToRetailUsd,
} from "./credit-metering";

describe("credit metering pricing math", () => {
  test("locks exact 50% margin pricing constants ($0.01 provider = 2 cr = $0.02 retail)", () => {
    expect(MICROUSD_PER_CREDIT).toBe(5_000);
    expect(MILLICREDITS_PER_CREDIT).toBe(1_000);
    expect(MICROUSD_PER_MILLICREDIT).toBe(5);
    expect(PRO_VIEWER_MIN_BILLABLE_MILLICREDITS).toBe(1_000);
    expect(FARGATE_RENDER_USD_PER_HOUR).toBe(0.1174);
    expect(S3_EGRESS_USD_PER_GB).toBe(0.085);
    expect(STUDIO_SESSION_ID_HEADER).toBe("x-studio-session-id");

    // $0.01 provider cost (10,000 micro-USD) => 2,000 mCr (2 cr) => $0.02 retail USD (50% margin).
    const mCr = microusdToMillicredits(10_000);
    expect(mCr).toBe(2_000);
    expect(millicreditsToRetailUsd(mCr)).toBe(0.02);
    expect(millicreditsToRetailUsd(PRO_VIEWER_MIN_BILLABLE_MILLICREDITS)).toBe(0.01);
  });

  test("microusdToMillicredits rounds up conservatively with integer-safe precision", () => {
    expect(microusdToMillicredits(0)).toBe(0);
    expect(Object.is(microusdToMillicredits(-0), 0)).toBe(true);
    expect(microusdToMillicredits(1)).toBe(1);
    expect(microusdToMillicredits(4)).toBe(1);
    expect(microusdToMillicredits(5)).toBe(1);
    expect(microusdToMillicredits(6)).toBe(2);
    expect(microusdToMillicredits(5_000)).toBe(1_000);
    expect(microusdToMillicredits(10_000)).toBe(2_000);
    expect(microusdToMillicredits(10_001)).toBe(2_001);
    expect(microusdToMillicredits(0.1)).toBe(1);
    // Large safe integer near 1e12 ($1M provider cost) remains exact.
    expect(microusdToMillicredits(1_000_000_000_005)).toBe(200_000_000_001);
    expect(microusdToMillicredits(1_000_000_000_006)).toBe(200_000_000_002);

    for (const bad of [-1, -0.001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => microusdToMillicredits(bad)).toThrow(RangeError);
    }
  });

  test("millicreditsToRetailUsd validates inputs and avoids floating drift", () => {
    expect(millicreditsToRetailUsd(0)).toBe(0);
    expect(millicreditsToRetailUsd(1_000)).toBe(0.01);
    expect(millicreditsToRetailUsd(2_000)).toBe(0.02);
    expect(millicreditsToRetailUsd(1_400)).toBe(0.014);
    expect(millicreditsToRetailUsd(42_400)).toBe(0.424);

    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => millicreditsToRetailUsd(bad)).toThrow(RangeError);
    }
  });

  test("computeRenderCostMicrousd combines Fargate wall time and S3 egress conservatively", () => {
    expect(computeRenderCostMicrousd({ wallSeconds: 0 })).toBe(0);
    expect(computeRenderCostMicrousd({ wallSeconds: 0, egressBytes: 0 })).toBe(0);
    // 1 hour Fargate render = $0.1174 = 117,400 micro-USD.
    expect(computeRenderCostMicrousd({ wallSeconds: 3_600 })).toBe(117_400);
    // 1 GB S3 egress = $0.085 = 85,000 micro-USD.
    expect(computeRenderCostMicrousd({ wallSeconds: 0, egressBytes: 1_000_000_000 })).toBe(85_000);
    // 1 hour + 1 GB combined.
    expect(computeRenderCostMicrousd({ wallSeconds: 3_600, egressBytes: 1_000_000_000 })).toBe(202_400);
    // 60 seconds = 117,400 / 60 = 1956.666... => ceiled to 1957 micro-USD.
    expect(computeRenderCostMicrousd({ wallSeconds: 60 })).toBe(1_957);
    // 90 seconds + 50 MB egress: 2935 + 4250 = 7185 micro-USD.
    expect(computeRenderCostMicrousd({ wallSeconds: 90, egressBytes: 50_000_000 })).toBe(7_185);

    expect(() => computeRenderCostMicrousd({ wallSeconds: -1 })).toThrow(RangeError);
    expect(() => computeRenderCostMicrousd({ wallSeconds: 10, egressBytes: -1 })).toThrow(RangeError);
    expect(() => computeRenderCostMicrousd({ wallSeconds: Number.NaN })).toThrow(RangeError);
  });

  test("formatCredits and formatUsdFromMicrousd format tabular values cleanly", () => {
    expect(formatCredits(0)).toBe("0 cr");
    expect(formatCredits(-0)).toBe("0 cr");
    expect(formatCredits(2_000)).toBe("2 cr");
    expect(formatCredits(42_400)).toBe("42.4 cr");
    expect(formatCredits(42_450)).toBe("42.45 cr");
    expect(formatCredits(1)).toBe("0.001 cr");
    expect(formatCredits(1_250_000)).toBe("1,250 cr");
    expect(formatCredits(-2_000)).toBe("-2 cr");
    expect(() => formatCredits(Number.NaN)).toThrow(RangeError);

    expect(formatUsdFromMicrousd(0)).toBe("$0.00");
    expect(formatUsdFromMicrousd(-0)).toBe("$0.00");
    expect(formatUsdFromMicrousd(210_000)).toBe("$0.21");
    expect(formatUsdFromMicrousd(10_000)).toBe("$0.01");
    expect(formatUsdFromMicrousd(5_000)).toBe("$0.0050");
    expect(formatUsdFromMicrousd(50)).toBe("$0.00005");
    expect(formatUsdFromMicrousd(12_340_000)).toBe("$12.34");
    expect(formatUsdFromMicrousd(-210_000)).toBe("-$0.21");
    expect(() => formatUsdFromMicrousd(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});

describe("credit metering enums, session IDs, and decoders", () => {
  test("type guards match every canonical enum value and reject unknowns", () => {
    for (const v of CREDIT_TIERS) expect(isCreditTier(v)).toBe(true);
    for (const v of CREDIT_BILLING_MODES) expect(isCreditBillingMode(v)).toBe(true);
    for (const v of CREDIT_OPERATION_KINDS) expect(isCreditOperationKind(v)).toBe(true);
    for (const v of CREDIT_HOLD_STATES) expect(isCreditHoldState(v)).toBe(true);
    for (const v of CREDIT_LEDGER_ENTRY_TYPES) expect(isCreditLedgerEntryType(v)).toBe(true);

    expect(isCreditTier("enterprise")).toBe(false);
    expect(isCreditBillingMode("free")).toBe(false);
    expect(isCreditOperationKind("unknown")).toBe(false);
    expect(isCreditHoldState("pending")).toBe(false);
    expect(isCreditLedgerEntryType("bonus")).toBe(false);
  });

  test("validates Studio session UUIDs strictly", () => {
    const validV4 = "550e8400-e29b-41d4-a716-446655440000";
    const validV7 = "01944c16-7f2b-7a10-9c44-2d3f4a5b6c7d";
    expect(isValidStudioSessionId(validV4)).toBe(true);
    expect(isValidStudioSessionId(validV4.toUpperCase())).toBe(true);
    expect(isValidStudioSessionId(validV7)).toBe(true);

    for (const bad of [
      "",
      "not-a-uuid",
      "00000000-0000-0000-0000-000000000000", // nil UUID (version 0, variant 0)
      "550e8400-e29b-91d4-a716-446655440000", // invalid version 9
      "550e8400-e29b-41d4-c716-446655440000", // invalid variant c
      ` ${validV4} `,
      null,
      123,
    ]) {
      expect(isValidStudioSessionId(bad)).toBe(false);
    }
  });

  test("decodes valid CreditQuote and rejects malformed quotes", () => {
    const quote = {
      minMillicredits: 2_000,
      maxHoldMillicredits: 6_000,
      estimatedProviderCostMicrousd: 10_000,
      unpriced: false,
      pricingSource: "google-gemini-nano-banana-3",
      itemCount: 2,
    };
    expect(decodeCreditQuote(quote)).toEqual(quote);

    for (const bad of [
      { ...quote, maxHoldMillicredits: 1_000 }, // maxHold < min
      { ...quote, minMillicredits: -1 },
      { ...quote, minMillicredits: 1.5 },
      { ...quote, estimatedProviderCostMicrousd: -5 },
      { ...quote, unpriced: "no" },
      { ...quote, pricingSource: "" },
      { ...quote, itemCount: -1 },
      { ...quote, extra: true },
      null,
    ]) {
      expect(() => decodeCreditQuote(bad)).toThrow();
    }
  });

  test("creates empty spend summary and strictly decodes StudioSessionSpendSummary", () => {
    const sessionId = "550e8400-e29b-41d4-a716-446655440000";
    const empty = emptyStudioSessionSpendSummary(sessionId);
    expect(decodeStudioSessionSpendSummary(empty)).toEqual(empty);
    expect(() => emptyStudioSessionSpendSummary("bad-id")).toThrow();

    const populated = {
      sessionId,
      heldMillicredits: 4_000,
      settledMillicredits: 12_500,
      providerCostMicrousd: 62_500,
      activeHolds: 1,
      unpricedCount: 0,
      uncertainCount: 0,
      byKind: {
        visual_scene: {
          heldMillicredits: 4_000,
          settledMillicredits: 8_000,
          providerCostMicrousd: 40_000,
          count: 3,
          unpricedCount: 0,
          uncertainCount: 0,
        },
        audio_clip_retake: {
          heldMillicredits: 0,
          settledMillicredits: 4_500,
          providerCostMicrousd: 22_500,
          count: 2,
          unpricedCount: 0,
          uncertainCount: 0,
        },
      },
    };
    expect(decodeStudioSessionSpendSummary(populated)).toEqual(populated);

    for (const bad of [
      { ...populated, sessionId: "not-a-uuid" },
      { ...populated, heldMillicredits: -1 },
      { ...populated, activeHolds: 1.5 },
      { ...populated, byKind: { bogus_kind: populated.byKind.visual_scene } },
      { ...populated, byKind: { visual_scene: { ...populated.byKind.visual_scene, count: -1 } } },
      { ...populated, byKind: { visual_scene: { ...populated.byKind.visual_scene, extra: 1 } } },
      { ...populated, extra: true },
    ]) {
      expect(() => decodeStudioSessionSpendSummary(bad)).toThrow();
    }
  });
});
