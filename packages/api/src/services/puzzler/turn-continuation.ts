import { parseStructuredDocument, type ModelAssistantContinuation, type ModelInvocationMessage } from "@influence/engine";

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

type ResponsesItem = Extract<ModelAssistantContinuation, { items: unknown }>["items"][number];
type MessagesBlock = Extract<ModelAssistantContinuation, { blocks: unknown }>["blocks"][number];
const cleanString = (value: unknown): value is string => typeof value === "string" && !value.includes("[REDACTED]");

function isResponsesAssistantItem(value: unknown): value is ResponsesItem {
  const item = record(value);
  return item?.type === "reasoning" ? cleanString(item.encrypted_content) && !!item.encrypted_content && Array.isArray(item.summary)
    : item?.type === "message" && item.role === "assistant" && Array.isArray(item.content)
      && item.content.every(part => record(part)?.type === "output_text" && cleanString(record(part)?.text));
}
function isMessagesAssistantBlock(value: unknown): value is MessagesBlock {
  const block = record(value);
  if (block?.type === "thinking") return cleanString(block.thinking) && cleanString(block.signature) && !!block.signature;
  if (block?.type === "redacted_thinking") return cleanString(block.data) && !!block.data;
  return block?.type === "text" && cleanString(block.text);
}

/** Replay whole native assistant turns only when their complete blocks can be sent unchanged. */
export function retainedTurnAssistant(outcome: unknown, transport: string, model: string): ModelInvocationMessage | undefined {
  const normalized = record(outcome);
  if (typeof normalized?.text !== "string" || normalized.transport !== transport) return undefined;
  const native = record(normalized.nativeResponse);
  let continuation: ModelAssistantContinuation | undefined;
  if (transport === "anthropic.messages" && Array.isArray(native?.content) && native.content.every(isMessagesAssistantBlock)
    && native.content.some(block => block.type === "thinking" || block.type === "redacted_thinking")) {
    continuation = { transport, model, blocks: native.content };
  }
  if ((transport === "openai.responses" || transport === "meta-muse.responses" || transport === "xai.responses")
    && Array.isArray(native?.output) && native.output.every(isResponsesAssistantItem)
    && native.output.some(item => item.type === "reasoning")) {
    continuation = { transport, model, items: native.output };
  }
  if (!continuation) {
    try { parseStructuredDocument(normalized.text); }
    catch { return undefined; }
  }
  return { role: "assistant", content: normalized.text, ...(continuation && { continuation }) };
}
