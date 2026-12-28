import { type StructuredDomainDecodeResult, validateExactStructuredValue } from "../../structured-output";

export interface AgentToolSemanticDecoder<TProviderValue, TDomainValue> {
  /** Must equal the private-trace action for this invocation. */
  action: string;
  decodeProvider(value: TProviderValue): StructuredDomainDecodeResult<TDomainValue>;
  decodeAccepted(
    value: unknown,
    domainSchema: Readonly<Record<string, unknown>>,
  ): StructuredDomainDecodeResult<TDomainValue>;
}

export function agentToolSemanticDecoder<TValue>(
  action: string,
  validate: (value: TValue) => string | null,
): AgentToolSemanticDecoder<TValue, TValue> {
  const decode = (value: TValue): StructuredDomainDecodeResult<TValue> => {
    const message = validate(value);
    return message ? { status: "invalid", message } : { status: "valid", value };
  };
  return {
    action,
    decodeProvider: decode,
    decodeAccepted: (value, domainSchema) => {
      const exact = validateExactStructuredValue(domainSchema, value, `Accepted agent tool ${action}`);
      if (exact.status === "invalid") return exact;
      return decode(value as TValue);
    },
  };
}

type Schema = Readonly<Record<string, unknown>>;

/**
 * Recovery checks the exact domain schema, translates back to provider vocabulary,
 * then runs the live semantic checks again. Only a lossless round trip may be reused.
 */
export function mappedAgentToolSemanticDecoder<TProviderValue, TDomainValue>(
  action: string,
  decodeProvider: (value: TProviderValue) => StructuredDomainDecodeResult<TDomainValue>,
  recovery: {
    schema(providerSchema: Schema): Schema;
    project(value: TDomainValue, providerSchema: Schema): StructuredDomainDecodeResult<TProviderValue>;
    label?: string;
  },
): AgentToolSemanticDecoder<TProviderValue, TDomainValue> {
  const label = recovery.label ?? `Accepted agent tool ${action}`;
  return {
    action,
    decodeProvider,
    decodeAccepted(value, providerSchema) {
      const exact = validateExactStructuredValue(recovery.schema(providerSchema), value, label);
      if (exact.status === "invalid") return exact;
      const provider = recovery.project(value as TDomainValue, providerSchema);
      if (provider.status === "invalid") return provider;
      const replayed = decodeProvider(provider.value);
      if (replayed.status === "invalid") return replayed;
      return canonicalJson(replayed.value) === canonicalJson(value)
        ? replayed
        : { status: "invalid", message: `${label} is not the canonical accepted domain value.` };
    },
  };
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
