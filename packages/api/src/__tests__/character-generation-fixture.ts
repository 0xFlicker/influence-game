import type { DrizzleDB } from "../db/index.js";
import { processCharacterReference } from "../services/character-reference-jobs.js";

/** Mock only the provider transport; exercise the real worker, journal and storage. */
export async function processMockCharacterReference(
  db: DrizzleDB,
  image: Uint8Array,
  fallback = false,
  detectHead = false,
  beforeImageResponse?: () => Promise<void>,
) {
  const fetchBefore = globalThis.fetch;
  const keys = ["OPENAI_API_KEY", "GEMINI_API_KEY"] as const;
  const previous = keys.map((key) => process.env[key]);
  process.env.OPENAI_API_KEY = "provider-free-openai";
  process.env.GEMINI_API_KEY = "provider-free-gemini";
  let images = 0;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/images/")) {
        images++;
        await beforeImageResponse?.();
        if (fallback && url.includes("openai.com"))
          return new Response("Unavailable", { status: 503 });
        return Response.json({
          data: [{ b64_json: Buffer.from(image).toString("base64") }],
          usage: { images: 1 },
        });
      }
      if (url.includes("/v1/interactions") || url.includes("/v1beta/interactions")) {
        images++;
        await beforeImageResponse?.();
        return Response.json({
          id: "int_fixture",
          status: "completed",
          steps: [{ type: "model_output", content: [{ type: "image", mime_type: "image/png", data: Buffer.from(image).toString("base64") }] }],
          usage: { total_input_tokens: 100, output_tokens_by_modality: [{ modality: "image", tokens: 1680 }] },
        });
      }
      if (url.endsWith("/responses") && detectHead) {
        return Response.json({
          status: "completed",
          usage: { input_tokens: 10, output_tokens: 10 },
          output: [{ type: "message", content: [{
            type: "output_text",
            text: JSON.stringify({ count: 1, anchors: [{
              playerId: "character",
              label: 1,
              confidence: "clear",
              head: { x: 0.4, y: 0.07, width: 0.2, height: 0.15 },
            }] }),
          }] }],
        });
      }
      // Localization fails explicitly so the user confirms the crop in the real UI.
      if (url.includes("openai.com"))
        return Response.json(
          { error: "Manual portrait fixture" },
          { status: 503 },
        );
      throw new Error(`Unexpected provider request: ${url}`);
    },
    { preconnect: fetchBefore.preconnect },
  );
  try {
    await processCharacterReference(
      db,
      undefined,
      fallback
        ? { imageModel: "openai:gpt-image-2.6", fallback: { model: "google:gemini-nano-banana-2.1" } }
        : undefined,
    );
    return images;
  } finally {
    globalThis.fetch = fetchBefore;
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
  }
}
export function characterGenerationInput(requestId: string, name: string) {
  return {
    requestId,
    operation: "create",
    name,
    personaKey: "strategic",
    avatarUrl: null,
    fullBodyReferenceUrl: null,
    visualDesign: "A patient investigator in a bronze coat",
    performanceInstructions: "",
  };
}
