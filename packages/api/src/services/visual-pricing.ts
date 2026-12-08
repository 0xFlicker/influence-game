import type { VisualImageReceipt } from "./visual-image-provider.js";

const record = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const count = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
/** Published standard rates, checked 2026-09-26. Missing usage remains unpriced. */
export function visualReceiptCostMicrousd(receipt: VisualImageReceipt): number | null {
  if (receipt.chargeUncertain || receipt.status === null) return null;
  if (receipt.status < 200 || receipt.status >= 300) return 0;
  if (receipt.provider === "xai" && receipt.model === "grok-imagine-image-2.0" && receipt.imageInputs !== undefined) {
    // Fixed production request: one 2K/medium output, $0.01 per reference.
    return 80_000 + receipt.imageInputs * 10_000;
  }
  const usage = record(receipt.usage);
  if (!usage) return null;
  if (receipt.provider === "google") {
    return googleVisualCostMicrousd(receipt.model, usage);
  }
  const output = count(usage.output_tokens), input = count(usage.input_tokens);
  if (output === null || input === null) return null;
  const details = record(usage.input_tokens_details);
  const cached = count(details?.cached_tokens ?? 0);
  if (cached === null || cached > input) return null;
  if (receipt.model === "gpt-5.6-luna" || receipt.model === "gpt-5.6-sol" || receipt.model === "gpt-6-sol" || receipt.model === "gpt-6.2-sol") {
    const writes = count(details?.cache_write_tokens ?? 0);
    if (writes === null || writes + cached > input) return null;
    const rates = receipt.model === "gpt-6.2-sol"
      ? (input > 272_000 ? { input: 4, write: 5, cached: 0.2, output: 15 } : { input: 2, write: 2.5, cached: 0.1, output: 10 })
      : receipt.model === "gpt-6-sol" ? { input: 2, write: 2.5, cached: 0.2, output: 10 } : receipt.model === "gpt-5.6-sol" ? { input: 4, write: 5, cached: 0.4, output: 20 } : { input: 0.20, write: 0.25, cached: 0.02, output: 1.20 };
    return Math.round((input - cached - writes) * rates.input + writes * rates.write + cached * rates.cached + output * rates.output);
  }
  if (!["gpt-image-2", "gpt-image-2.6-flare", "gpt-image-2.6-sunburst"].includes(receipt.model)) return null;
  const text = count(details?.text_tokens), image = count(details?.image_tokens);
  if (text === null || image === null || text + image !== input) return null;
  const cacheDetails = record(details?.cached_tokens_details);
  const cachedText = count(cacheDetails?.text_tokens ?? (cached === 0 ? 0 : undefined));
  const cachedImage = count(cacheDetails?.image_tokens ?? (cached === 0 ? 0 : undefined));
  if (cachedText === null || cachedImage === null || cachedText + cachedImage !== cached || cachedText > text || cachedImage > image) return null;
  return Math.round((text - cachedText) * 5 + cachedText * 1.25 + (image - cachedImage) * 8 + cachedImage * 2 + output * 30);
}

/** Audited 2026-12-08 Google Nano Banana Standard rates (USD per 1M tokens = micro-USD per token). */
const GOOGLE_IMAGE_RATES: Readonly<Record<string, { input: number; textOutput: number; imageOutput: number }>> = {
  "gemini-nano-banana-3": { input: 1.5, textOutput: 7.5, imageOutput: 30 },
  "gemini-nano-banana-2.1": { input: 1.5, textOutput: 7.5, imageOutput: 30 },
  "gemini-3-pro-image": { input: 2, textOutput: 12, imageOutput: 120 },
};

function googleVisualCostMicrousd(model: string, usage: Record<string, unknown>): number | null {
  const rates = GOOGLE_IMAGE_RATES[model];
  if (!rates) return null;
  const input = count(usage.total_input_tokens);
  const thoughts = count(usage.total_thought_tokens ?? 0);
  const totalOutput = usage.total_output_tokens === undefined ? null : count(usage.total_output_tokens);
  const modalities = Array.isArray(usage.output_tokens_by_modality) ? usage.output_tokens_by_modality : null;
  if (input === null || thoughts === null || !modalities || modalities.length === 0) return null;
  if (usage.total_output_tokens !== undefined && totalOutput === null) return null;
  let imageOutput = 0;
  let textOutput = 0;
  for (const entry of modalities) {
    const item = record(entry);
    const tokens = count(item?.tokens);
    const modality = typeof item?.modality === "string" ? item.modality.toLowerCase() : null;
    if (tokens === null || !modality) return null;
    if (modality === "image") imageOutput += tokens;
    else if (modality === "text") textOutput += tokens;
    else if (tokens > 0) return null;
  }
  const modalitySum = imageOutput + textOutput;
  if (totalOutput !== null && totalOutput < modalitySum) return null;
  // Multi-layer NB3 responses can include text output tokens in total_output_tokens
  // that are omitted from output_tokens_by_modality. Price that residual as text output.
  const residualTextOutput = totalOutput === null ? 0 : totalOutput - modalitySum;
  return Math.round(input * rates.input + (textOutput + residualTextOutput + thoughts) * rates.textOutput + imageOutput * rates.imageOutput);
}
