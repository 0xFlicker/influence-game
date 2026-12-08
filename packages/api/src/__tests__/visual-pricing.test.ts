import { expect, test } from "bun:test";
import { visualReceiptCostMicrousd } from "../services/visual-pricing";
import type { VisualImageReceipt } from "../services/visual-image-provider";
const receipt: VisualImageReceipt = { provider: "openai", model: "gpt-image-2", requestHash: "test", requestId: null, status: 200, elapsedMs: 1, chargeUncertain: false, usage: null };
test("image token costs distinguish text, images and cached inputs", () => {
  expect(visualReceiptCostMicrousd({ ...receipt, usage: { input_tokens: 1000, output_tokens: 200, input_tokens_details: { text_tokens: 200, image_tokens: 800, cached_tokens: 100, cached_tokens_details: { text_tokens: 20, image_tokens: 80 } } } })).toBe(12845);
  expect(visualReceiptCostMicrousd({ ...receipt, provider: "xai", model: "grok-imagine-image-2.0", imageInputs: 3 })).toBe(110000);
});
test("unknown and inconsistent receipts stay unpriced and rejected requests cost zero", () => {
  expect(visualReceiptCostMicrousd(receipt)).toBeNull();
  expect(visualReceiptCostMicrousd({ ...receipt, chargeUncertain: true, status: 503 })).toBeNull();
  expect(visualReceiptCostMicrousd({ ...receipt, status: 400 })).toBe(0);
  expect(visualReceiptCostMicrousd({ ...receipt, usage: { input_tokens: 10, output_tokens: 10, input_tokens_details: { image_tokens: 20, text_tokens: 1 } } })).toBeNull();
});
test("vision usage accounts for cache reads and writes", () => {
  expect(visualReceiptCostMicrousd({ ...receipt, model: "gpt-5.6-luna", usage: { input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 100, cache_write_tokens: 100 } } })).toBe(307);
});
test("GPT-6.2 Sol and GPT-6 Sol localization rates preserve historical receipts and apply lower cached input cost", () => {
  const usage = { input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 100, cache_write_tokens: 100 } };
  expect(visualReceiptCostMicrousd({ ...receipt, model: "gpt-6.2-sol", usage })).toBe(2860);
  expect(visualReceiptCostMicrousd({ ...receipt, model: "gpt-6-sol", usage })).toBe(2870);
  expect(visualReceiptCostMicrousd({ ...receipt, model: "gpt-5.6-sol", usage })).toBe(5740);
  // Long-context tier (> 272K input tokens) on gpt-6.2-sol
  expect(visualReceiptCostMicrousd({ ...receipt, model: "gpt-6.2-sol", usage: { input_tokens: 280_000, output_tokens: 1000, input_tokens_details: { cached_tokens: 100_000, cache_write_tokens: 0 } } })).toBe(755_000);
});
test("Google Nano Banana pricing computes exact split-modality microUSD, prices residual text output tokens, and fails closed when modality breakdown is absent", () => {
  expect(visualReceiptCostMicrousd({
    ...receipt,
    provider: "google",
    model: "gemini-nano-banana-3",
    usage: {
      total_input_tokens: 175,
      total_thought_tokens: 1_443,
      total_output_tokens: 1_680,
      output_tokens_by_modality: [{ modality: "image", tokens: 1_680 }],
    },
  })).toBe(61_485);
  // Multi-layer NB3 responses can include unlisted text output tokens in total_output_tokens.
  expect(visualReceiptCostMicrousd({
    ...receipt,
    provider: "google",
    model: "gemini-nano-banana-3",
    usage: {
      total_input_tokens: 1_271,
      total_thought_tokens: 12_955,
      total_output_tokens: 5_613,
      output_tokens_by_modality: [{ modality: "image", tokens: 5_040 }],
    },
  })).toBe(254_567);
  expect(visualReceiptCostMicrousd({
    ...receipt,
    provider: "google",
    model: "gemini-nano-banana-2.1",
    usage: {
      total_input_tokens: 2_000,
      total_thought_tokens: 500,
      output_tokens_by_modality: [{ modality: "image", tokens: 1_680 }, { modality: "text", tokens: 0 }],
    },
  })).toBe(57_150);
  expect(visualReceiptCostMicrousd({
    ...receipt,
    provider: "google",
    model: "gemini-3-pro-image",
    usage: {
      total_input_tokens: 1_000,
      total_thought_tokens: 100,
      output_tokens_by_modality: [{ modality: "image", tokens: 1_120 }],
    },
  })).toBe(137_600);
  expect(visualReceiptCostMicrousd({
    ...receipt,
    provider: "google",
    model: "gemini-nano-banana-3",
    usage: { total_input_tokens: 1_000, total_output_tokens: 1_000, output_tokens_by_modality: [{ modality: "image", tokens: 1_680 }] },
  })).toBeNull();
  expect(visualReceiptCostMicrousd({
    ...receipt,
    provider: "google",
    model: "gemini-nano-banana-2.1",
    usage: { total_input_tokens: 1_000, total_output_tokens: 1_680 },
  })).toBeNull();
});
