import type {
  WerewolfAcceptedAction,
  WerewolfConversationState,
  WerewolfDayResult,
  WerewolfDecision,
  WerewolfDiscussion,
  WerewolfDiscussionTurn,
  WerewolfNightResult,
  WerewolfOutcome,
  WerewolfPackVote,
} from "./types";

/** Exact own-enumerable key check without allocating a sorted copy. */
export function hasExactKeys(value: object, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  if (keys.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (!Object.hasOwn(value, expected[i]!)) return false;
  }
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Exact canonical-JSON structural equality matching hashCanonicalJson(left) === hashCanonicalJson(right):
 * finite numbers with -0 === 0, dense undecorated arrays, plain objects, no undefined/non-JSON values,
 * independent of object key order.
 */
export function canonicalSame(left: unknown, right: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (left === null || right === null) return left === right;
  const lt = typeof left;
  if (lt !== typeof right) return false;
  if (lt === "string" || lt === "boolean") return left === right;
  if (lt === "number") {
    return Number.isFinite(left as number) && Number.isFinite(right as number) && left === right;
  }
  if (lt !== "object") return false;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    if (Object.keys(left).length !== left.length || Object.keys(right).length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
      if (!canonicalSame(left[i], right[i], depth + 1)) return false;
    }
    return true;
  }
  if (Array.isArray(right)) return false;
  if (!isPlainObject(left) || !isPlainObject(right)) return false;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (!Object.hasOwn(right, key) || !canonicalSame(left[key], right[key], depth + 1)) return false;
  }
  return true;
}

export function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function cloneDecision(decision: WerewolfDecision): WerewolfDecision {
  return decision.kind === "opening"
    ? { ...decision, recipientIds: [...decision.recipientIds] }
    : { ...decision };
}

export function cloneAcceptedAction(action: WerewolfAcceptedAction): WerewolfAcceptedAction {
  const cloned: WerewolfAcceptedAction = {
    ...action,
    legalTargetIds: [...action.legalTargetIds],
    decision: cloneDecision(action.decision),
  };
  if ("legalRecipientIds" in cloned) cloned.legalRecipientIds = [...cloned.legalRecipientIds];
  if ("legalReplyIds" in cloned) cloned.legalReplyIds = [...cloned.legalReplyIds];
  if ("usableItemIds" in cloned) cloned.usableItemIds = [...cloned.usableItemIds];
  if ("packTurn" in cloned && cloned.packTurn) cloned.packTurn = { ...cloned.packTurn };
  return cloned;
}

export function cloneConversation(c: WerewolfConversationState): WerewolfConversationState {
  return {
    ...c,
    order: [...c.order],
    voterIds: [...c.voterIds],
    lastOffered: { ...c.lastOffered },
    silentIds: [...c.silentIds],
    unavailableIds: [...c.unavailableIds],
  };
}

export function cloneDiscussion(d: WerewolfDiscussion): WerewolfDiscussion {
  return {
    ...d,
    initiativeIds: [...d.initiativeIds],
    recipientIds: [...d.recipientIds],
    respondentIds: [...d.respondentIds],
    latestStatement: d.latestStatement ? { ...d.latestStatement } : null,
  };
}

export function cloneDiscussionTurn(t: WerewolfDiscussionTurn): WerewolfDiscussionTurn {
  return { ...t, recipientIds: [...t.recipientIds] };
}

export function clonePackVote(v: WerewolfPackVote): WerewolfPackVote {
  return {
    ...v,
    ballots: v.ballots.map((b) => ({ ...b })),
    ...(v.discussion ? { discussion: { ...v.discussion } } : {}),
  };
}

export function cloneNightResult(r: WerewolfNightResult): WerewolfNightResult {
  return {
    ...r,
    investigation: r.investigation ? { ...r.investigation } : null,
    ...(r.snipe ? { snipe: { ...r.snipe } } : {}),
  };
}

export function cloneDayResult(r: WerewolfDayResult): WerewolfDayResult {
  return {
    ...r,
    ballots: r.ballots.map((b) => ({ ...b })),
    totals: { ...r.totals },
  };
}

export function cloneOutcome(o: WerewolfOutcome): WerewolfOutcome {
  return { ...o, winnerIds: [...o.winnerIds] };
}
