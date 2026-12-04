---
title: Preserve exact game contracts through Anthropic's native schema subset
module: Provider execution
problem_type: integration_issue
date: 2026-10-25
tags: [anthropic, structured-output, schema, provider-journal, accounting]
---

The native Messages API advertises strict JSON output, but its grammar compiler
does not implement every JSON Schema constraint used by game decisions. Live
Haiku 5.5 calls rejected numeric bounds, heterogeneous nullable enum/type
combinations, and some patterns or nullable branches as too complex. Merely
removing those constraints would weaken the model's decision contract.

`anthropic-output-schema.ts` uses explicit reversible wire encodings instead:
bounded integers become exact enums, nullable nonempty text uses empty text for
null, nullable enum choices use exact strings, and bounded arrays use numbered
properties in closed objects. The adapter validates the native wire value,
decodes only that declared representation, and validates the original schema
before the owning semantic validator runs. It never repairs malformed JSON or
invents missing decisions. Unsupported schema transformations fail closed.

Avoid `\\s|\\S` expansion and `{min,max}` range quantifiers in string `pattern`
fields: Anthropic's native grammar compiler rejects range quantifiers on
`(.|[\\n\\r\\u2028\\u2029])` (`Cannot apply a range quantifier to this regex`,
confirmed live on Haiku 5.5 `house-summary-author` `maxLength: 1200`). Enforce
non-emptiness on the wire without range quantifiers, keep variable-length
upper-bounded lists (`minItems <= 1`, `maxItems - minItems > 3`) as flat native
arrays rather than dozens of numbered-object `anyOf` branches, and validate
exact `minLength`/`maxLength`/`maxItems` against the original schema in `decode()`
before semantic acceptance.

Usage must be captured before decoding. Typed failure accounting takes precedence
over attempts to infer usage from the raw SDK response. Native `standard_only`
requests freeze the Standard card; unknown tiers remain unpriced. Do not rewrite
old receipts when a price-normalization bug is fixed: retain them and report a
separate audit estimate. Local health probes share the task budget and settle
only after their evidence is durable. Unknown usage keeps its reservation.

See [native provider documentation](../../native-anthropic.md) and
[evaluation evidence](../../research/2026-10-25-anthropic-native-provider/evaluation.md).
For the complete integration workflow, see
[native provider integration](../integration-issues/native-model-provider-integration.md).
