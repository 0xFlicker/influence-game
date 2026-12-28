import type { PrivateTraceSink } from "../game-runner.types";
import type { InfluenceDecisionContractVersion } from "../influence-decision-speech";
import type { LlmProviderRuntime, OpenAIReasoningSummaryMode } from "../llm-client";
import type { ModelReasoningPolicy, ModelRequestCapabilities, ProviderProfileId } from "../model-catalog";
import type { LlmProviderAdapter } from "../model-invocation";
import type { ProviderExecutionHooks } from "../provider-execution";
import type { ExternalSeatMemorySearch } from "../seat-tool-bridge";
import type { AgentGender } from "../types";
import type OpenAI from "openai";

export interface InfluenceAgentOptions {
  /** Stored character gender, never inferred from names or prose. */
  gender?: AgentGender | null;
  /** Frozen replay contract; new agents default to the current strict speech contract. */
  decisionContractVersion?: InfluenceDecisionContractVersion;
  /** Optional producer/debug trace sink for raw model-call evidence. */
  privateTraceSink?: PrivateTraceSink;
  /** Hosted OpenAI Responses API reasoning summary mode. OpenAI-compatible local providers stay on chat completions. */
  openAIReasoningSummary?: OpenAIReasoningSummaryMode;
  providerProfileId?: ProviderProfileId;
  modelCapabilities?: ModelRequestCapabilities;
  reasoningPolicy?: ModelReasoningPolicy;
  catalogId?: string;
  /** Owner-authored behavior text layered after the selected archetype. */
  personalityPrompt?: string;
  /** Owner-authored strategy guidance included as private behavioral context. */
  strategyInstructions?: string;
  /** Frozen cross-game memory notebook block for entitled agents with memory enabled. */
  crossGameMemory?: string;
  /** Sampling temperature used only by providers that support it. */
  temperature?: number;
  /** Opaque evaluation lineage; production retains its game+actor cache lineage. */
  promptCacheLineage?: string;
  /** Enable in-process SeatToolBridge (`search_memory`, `lookup_*`, `simulate_tally`). Defaults to true. */
  seatToolsEnabled?: boolean;
  /** Optional database-backed hybrid vector+FTS search callback for `search_memory`. */
  externalMemorySearch?: ExternalSeatMemorySearch;
  /** Maximum structured provider attempts. Production retains the existing retry behavior. */
  structuredCallMaxAttempts?: number;
  /** Observable provider-attempt hooks used by durable API and simulation adapters. */
  providerExecutionHooks?: ProviderExecutionHooks;
  /** Ordered, sealed runtime entries. The constructor client/model remain the primary projection. */
  providerManifest?: readonly LlmProviderRuntime[];
}

export type AgentProviderClient =
  OpenAI | import("@anthropic-ai/sdk").default | import("@google/genai").GoogleGenAI | LlmProviderAdapter;
