"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AgentAvatar } from "@/components/agent-avatar";
import "./owner-learning-review.css";
import {
  dismissOwnerLearningPrompt,
  getAuthToken,
  getOwnerLearningEligibleInputs,
  recordOwnerLearningPromptImpression,
  type OwnerLearningEligibleInputs,
  type SavedAgent,
} from "@/lib/api";
import { formatAvailabilityTimestamp, reviewEntryPath, reviewPath } from "./owner-learning-model";

type EligibleProfile = OwnerLearningEligibleInputs["profiles"][number];

function matchesContextGame(profile: EligibleProfile, contextGameId: string): boolean {
  return profile.games.some((game) => game.gameId === contextGameId || game.slug === contextGameId);
}

function resolveProfilePrompt(
  eligible: OwnerLearningEligibleInputs,
  profile: EligibleProfile,
): {
  threshold: 1 | 3 | null;
  prominent: boolean;
  suppressedByDismissal: boolean;
  shouldSurfaceBanner: boolean;
} {
  if (profile.prompt) return profile.prompt;
  const freshCount = profile.freshGameCount ?? profile.qualifyingGameCount;
  const threshold: 1 | 3 | null = freshCount >= 3 ? 3 : freshCount >= 1 ? 1 : null;
  const suppressedByDismissal = eligible.prompt.suppressedByDismissal;
  const creditAvailable = eligible.credit.mode === "unlimited" || eligible.credit.balance === 1;
  return {
    threshold,
    prominent: threshold === 3 && creditAvailable && !suppressedByDismissal && eligible.prompt.prominent,
    suppressedByDismissal,
    shouldSurfaceBanner: threshold != null && creditAvailable && !suppressedByDismissal,
  };
}

export function OwnerLearningActivationView({
  eligible,
  contextAgentId,
  contextGameId,
  agents = [],
  onDismiss,
}: {
  eligible: OwnerLearningEligibleInputs;
  contextAgentId?: string;
  contextGameId?: string;
  agents?: SavedAgent[];
  onDismiss?: (target?: { agentProfileId: string; gameKind: "influence" | "werewolf" }) => void;
}) {
  const matchingProfiles = contextGameId
    ? eligible.profiles.filter((profile) => matchesContextGame(profile, contextGameId))
    : eligible.profiles;
  if (contextGameId && !matchingProfiles.length) return null;

  if (eligible.openReview) {
    const profile = eligible.profiles.find((entry) => entry.agentProfileId === eligible.openReview?.agentProfileId);
    const agent = agents.find((entry) => entry.id === eligible.openReview?.agentProfileId);
    return (
      <section className="olm-activation" data-variant="resume" data-testid="owner-learning-activation">
        <div className="olm-activation-copy">
          {agent && (
            <AgentAvatar
              avatarUrl={agent.transparentAvatarUrl ?? agent.avatarUrl}
              personaKey={agent.personaKey}
              persona={agent.personaKey ?? "strategic"}
              name={agent.name}
              size="12"
            />
          )}
          <div>
            <p>Coaching review in progress</p>
            <h2>Return to {profile?.name ?? "your open agent review"}</h2>
            <span>Your saved stage and match evidence are waiting. One review stays open at a time.</span>
          </div>
        </div>
        <Link href={reviewPath(eligible.openReview.agentProfileId, eligible.openReview.id)}>Resume review →</Link>
      </section>
    );
  }

  // Pick a profile strictly scoped to the current page context, or the highest-priority nudgeable profile.
  const scopedProfiles = contextAgentId
    ? matchingProfiles.filter((entry) => entry.agentProfileId === contextAgentId)
    : matchingProfiles;
  const profile = scopedProfiles.find((entry) => resolveProfilePrompt(eligible, entry).shouldSurfaceBanner)
    ?? (contextAgentId ? scopedProfiles[0] : null)
    ?? scopedProfiles.find((entry) => entry.agentProfileId === eligible.recommendedAgentProfileId)
    ?? scopedProfiles[0];

  if (!profile) return null;
  const profilePrompt = resolveProfilePrompt(eligible, profile);
  if (!profilePrompt.shouldSurfaceBanner) return null;

  const prominent = profilePrompt.prominent;
  const availability = activationAvailability(eligible, profile);
  const agent = agents.find((entry) => entry.id === profile.agentProfileId);
  const freshCount = profile.freshGameCount ?? profile.qualifyingGameCount;
  const isWerewolf = profile.gameKind === "werewolf";
  const prominentHeading = isWerewolf
    ? `${profile.name} has ${freshCount} new Werewolf games ready for coaching.`
    : `The room has more to say about ${profile.name}.`;
  const prominentDetail = isWerewolf
    ? "Review role execution, table reads, and faction play across the latest games."
    : "Compare accepted votes, alliances, and counterplay across the latest new games.";
  const subtleHeading = isWerewolf
    ? `Review ${profile.name}'s latest Werewolf game.`
    : `Review ${profile.name}'s latest game.`;

  return (
    <section
      className="olm-activation"
      data-variant={prominent ? "prominent" : "subtle"}
      data-testid="owner-learning-activation"
    >
      <div className="olm-activation-copy">
        {agent && (
          <AgentAvatar
            avatarUrl={agent.transparentAvatarUrl ?? agent.avatarUrl}
            personaKey={agent.personaKey}
            persona={agent.personaKey ?? "strategic"}
            name={agent.name}
            size="12"
          />
        )}
        <div>
          <p>{prominent ? "Three-game pattern ready" : availability.label}</p>
          <h2>{prominent ? prominentHeading : subtleHeading}</h2>
          <span>{prominent ? prominentDetail : availability.detail}</span>
        </div>
      </div>
      <div className="olm-activation-actions">
        {onDismiss && (
          <button
            type="button"
            onClick={() => onDismiss({ agentProfileId: profile.agentProfileId, gameKind: profile.gameKind })}
          >
            Not now
          </button>
        )}
        <Link href={`${reviewEntryPath(profile.agentProfileId)}?game=${profile.gameKind}`}>
          {prominent ? "Review the pattern" : "Open game review"} →
        </Link>
      </div>
    </section>
  );
}

export function OwnerLearningActivation({
  enabled,
  contextAgentId,
  contextGameId,
  agents,
}: {
  enabled: boolean;
  contextAgentId?: string;
  contextGameId?: string;
  agents?: SavedAgent[];
}) {
  const [eligible, setEligible] = useState<OwnerLearningEligibleInputs | null>(null);
  const [dismissedKeys, setDismissedKeys] = useState<Set<string>>(() => new Set());
  const impressedWatermark = useRef<string | null>(null);

  const load = useCallback(async () => {
    if (!enabled || !getAuthToken()) {
      setEligible(null);
      return;
    }
    try {
      setEligible(await getOwnerLearningEligibleInputs());
    } catch {
      setEligible(null);
    }
  }, [enabled]);

  useEffect(() => {
    void load();
    const onSession = () => void load();
    window.addEventListener("auth:session-ready", onSession);
    return () => window.removeEventListener("auth:session-ready", onSession);
  }, [load]);

  useEffect(() => {
    const threshold = eligible?.prompt.threshold;
    const completion = eligible?.credit.latestEligibleCompletion;
    if (
      (contextGameId && !eligible?.profiles.some((profile) => matchesContextGame(profile, contextGameId)))
      || !threshold
      || !completion
      || !eligible
      || (eligible.credit.mode === "metered" && eligible.credit.balance !== 1)
      || eligible.prompt.suppressedByDismissal
      || eligible.openReview
    ) return;
    const watermark = `${completion.completionAt}:${completion.gameId}:${threshold}`;
    if (impressedWatermark.current === watermark) return;
    impressedWatermark.current = watermark;
    void recordOwnerLearningPromptImpression(threshold).catch(() => undefined);
  }, [eligible, contextGameId]);

  async function dismiss(target?: { agentProfileId: string; gameKind: "influence" | "werewolf" }) {
    if (target) {
      setDismissedKeys((prev) => new Set(prev).add(`${target.agentProfileId}:${target.gameKind}`));
    }
    try {
      await dismissOwnerLearningPrompt(target);
    } finally {
      await load();
    }
  }

  if (!eligible) return null;
  const filteredEligible: OwnerLearningEligibleInputs = dismissedKeys.size === 0
    ? eligible
    : {
        ...eligible,
        profiles: eligible.profiles.map((profile) => {
          if (!dismissedKeys.has(`${profile.agentProfileId}:${profile.gameKind}`)) return profile;
          const base = resolveProfilePrompt(eligible, profile);
          return {
            ...profile,
            prompt: {
              ...base,
              hasCompletedReviewOnRevision: profile.prompt?.hasCompletedReviewOnRevision ?? false,
              freshGamesUntilNextNudge: profile.prompt?.freshGamesUntilNextNudge ?? 0,
              suppressedByDismissal: true,
              prominent: false,
              shouldSurfaceBanner: false,
            },
          };
        }),
      };

  return (
    <OwnerLearningActivationView
      eligible={filteredEligible}
      contextAgentId={contextAgentId}
      contextGameId={contextGameId}
      agents={agents}
      onDismiss={(target) => void dismiss(target)}
    />
  );
}

function activationAvailability(
  eligible: OwnerLearningEligibleInputs,
  profile: EligibleProfile,
): { label: string; detail: string } {
  const isWerewolf = profile.gameKind === "werewolf";
  if (eligible.credit.mode === "unlimited") {
    return {
      label: "Coaching review ready",
      detail: isWerewolf
        ? "Inspect accepted role decisions first, then run a private coaching review."
        : "Inspect the recorded match facts first, then start a private coaching review.",
    };
  }
  if (eligible.credit.balance === 1) {
    return {
      label: "1 review ready",
      detail: isWerewolf
        ? "Inspect accepted role decisions first, then start a private coaching review."
        : "Inspect the recorded match facts first, then start a private coaching review.",
    };
  }
  if (eligible.credit.nextAvailableAt) {
    return {
      label: "Next review cooling down",
      detail: `Next review available ${formatAvailabilityTimestamp(eligible.credit.nextAvailableAt)}. You can inspect the recorded facts now.`,
    };
  }
  return { label: "Review unavailable", detail: "Complete another qualifying game to unlock a review." };
}
