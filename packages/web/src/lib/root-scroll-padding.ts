/**
 * Coordinates `document.documentElement.style.scrollPaddingBottom` across multiple
 * independent bottom-docked UI surfaces (e.g. homepage sticky AI dock + fixed CTA dock)
 * so dismissing or updating one surface never restores a stale snapshot over another.
 */

interface RootScrollPaddingState {
  baseline: string;
  contributors: Map<string, string>;
  lastPublished: string;
}

const stateByDocument = new WeakMap<Document, RootScrollPaddingState>();

function computeEffectiveScrollPaddingBottom(state: RootScrollPaddingState): string {
  const values: string[] = [];
  if (state.baseline) {
    values.push(state.baseline);
  }
  for (const value of state.contributors.values()) {
    if (value && !values.includes(value)) {
      values.push(value);
    }
  }
  if (values.length === 0) return "";
  if (values.length === 1) return values[0]!;
  return `max(${values.join(", ")})`;
}

export function setRootScrollPaddingContribution(
  doc: Document | undefined,
  contributorId: string,
  value: string,
): void {
  if (!doc?.documentElement) return;
  const trimmed = value.trim();
  if (!trimmed) {
    clearRootScrollPaddingContribution(doc, contributorId);
    return;
  }

  const root = doc.documentElement;
  let state = stateByDocument.get(doc);
  if (!state) {
    const baseline = root.style.scrollPaddingBottom.trim();
    state = {
      baseline,
      contributors: new Map(),
      lastPublished: baseline,
    };
    stateByDocument.set(doc, state);
  }

  const prevContribution = state.contributors.get(contributorId);
  if (prevContribution === trimmed && root.style.scrollPaddingBottom === state.lastPublished) {
    return;
  }

  state.contributors.set(contributorId, trimmed);
  const next = computeEffectiveScrollPaddingBottom(state);
  if (state.lastPublished !== next || root.style.scrollPaddingBottom !== next) {
    state.lastPublished = next;
    root.style.scrollPaddingBottom = next;
  }
}

export function clearRootScrollPaddingContribution(
  doc: Document | undefined,
  contributorId: string,
): void {
  if (!doc?.documentElement) return;
  const state = stateByDocument.get(doc);
  if (!state || !state.contributors.has(contributorId)) return;

  state.contributors.delete(contributorId);
  const root = doc.documentElement;
  if (state.contributors.size === 0) {
    const baseline = state.baseline;
    stateByDocument.delete(doc);
    if (root.style.scrollPaddingBottom !== baseline) {
      root.style.scrollPaddingBottom = baseline;
    }
    return;
  }

  const next = computeEffectiveScrollPaddingBottom(state);
  if (state.lastPublished !== next || root.style.scrollPaddingBottom !== next) {
    state.lastPublished = next;
    root.style.scrollPaddingBottom = next;
  }
}
