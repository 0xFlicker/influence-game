import { parseStructuredDocument, type ModelAssistantContinuation, type ModelInvocation, type ModelInvocationMessage } from "@influence/engine";
import type { PackageReadReceipt } from "./package-runtime";

export interface HistoryEntry {
  assistant?: ModelInvocationMessage;
  reply: ModelInvocationMessage;
  revision: number;
  lookupResult?: string;
}

export interface PriorTurnEntry {
  user: ModelInvocationMessage;
  assistant: ModelInvocationMessage;
  revision: number;
  compactableSpans?: readonly string[];
}

export function retainedLookup(assistant: ModelInvocationMessage, revision: number, { candidate, result }: PackageReadReceipt,
  remainingReads: number, preview?: NonNullable<ModelInvocationMessage["images"]>[number]): HistoryEntry {
  const text = "Accepted tool result.\n" + JSON.stringify({ request: candidate, result, remainingReads });
  return { assistant, revision, lookupResult: JSON.stringify(result),
    reply: { role: "user", content: text, ...(preview && { images: [preview], imageTextContext: text }) } };
}

export function turnMessages(entries: readonly HistoryEntry[], adapted: boolean): ModelInvocationMessage[] {
  const native = !adapted && entries.every(entry => !entry.revision);
  return entries.flatMap(({ assistant, reply }) => {
    if (!assistant) return [reply];
    const { continuation: _continuation, ...text } = assistant;
    return [native ? assistant : text, reply];
  });
}

/**
 * Previous turns and subcalls are immutable for the lifetime of this decision,
 * including on restart. Keeps message[0] (system) stable and places accepted
 * prior seat turns ahead of the current user turn in append-only order so
 * providers reuse the KV prefix and receive native reasoning continuations.
 */
export function frozenTurnContext(
  initial: ModelInvocationMessage[],
  history: string[],
  completed: HistoryEntry[],
  priorTurns: readonly PriorTurnEntry[] = [],
) {
  const adapted =
    priorTurns.some(entry => entry.revision > 0) ||
    completed.some(entry => entry.revision > 0);
  const contextSpans: Array<NonNullable<ModelInvocation["contextSpans"]>[number]> = [];

  if (priorTurns.length === 0) {
    const messages = [...initial];
    contextSpans.push(...history.map(text => ({ text, format: "json" as const })));
    for (const entry of completed) {
      messages.push(...turnMessages([entry], adapted));
      if (entry.lookupResult) contextSpans.push({ text: entry.lookupResult, format: "json", messageIndex: messages.length - 1 });
    }
    return { messages, contextSpans };
  }

  const messages: ModelInvocationMessage[] = [];
  if (initial[0]) messages.push(initial[0]);
  for (const prior of priorTurns) {
    const priorUserIndex = messages.length;
    messages.push(prior.user);
    if (prior.compactableSpans?.length) {
      for (const span of prior.compactableSpans) {
        if (span.length >= 128) contextSpans.push({ text: span, format: "json", messageIndex: priorUserIndex });
      }
    } else if (typeof prior.user.content === "string" && prior.user.content.length >= 512) {
      contextSpans.push({ text: prior.user.content, format: "text", messageIndex: priorUserIndex });
    }
    const { continuation: _continuation, ...plainAssistant } = prior.assistant;
    messages.push(!adapted && prior.revision === 0 ? prior.assistant : plainAssistant);
  }
  const currentUserIndex = messages.length;
  messages.push(...initial.slice(1));
  for (const text of history) {
    contextSpans.push({ text, format: "json", messageIndex: currentUserIndex });
  }
  for (const entry of completed) {
    messages.push(...turnMessages([entry], adapted));
    if (entry.lookupResult) contextSpans.push({ text: entry.lookupResult, format: "json", messageIndex: messages.length - 1 });
  }
  return { messages, contextSpans };
}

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
