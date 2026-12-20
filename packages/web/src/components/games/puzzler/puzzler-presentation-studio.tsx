"use client";
/* eslint-disable @next/next/no-img-element -- Inline annotation pill thumbnails use direct data URLs. */

import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { accessDenied, useAdminSession } from "@/app/admin/admin-session";
import { HouseSelect, type HouseSelectOption } from "@/components/house-select";
import { ModelCombobox } from "@/components/model-combobox";
import { modelRateLabel } from "@/components/model-pricing";
import { apiFetch } from "@/lib/api";
import {
  buildsPath,
  createPresentationEdit,
  getPresentationEditions,
  getPuzzlerSource,
  updatePresentation,
  uploadPresentationAttachment,
  type PresentationEdition,
  type PuzzlerBuild,
  type PuzzlerBuildList,
  type PuzzlerBuildReasoningEffort,
  type PuzzlerRecordingSummary,
  type PuzzlerSource,
  type PuzzlerVersion,
} from "@/lib/puzzler-api";
import { presentationStudioPath, type PreviewAudience } from "@/lib/puzzler-replay-paths";
import { reasoningOptions } from "./build-form";
import {
  buildDisplayName,
  isActiveBuild,
  stageBadgeTone,
  stageLabels,
} from "./build-session-shared";
import { optionalBudgetUsd } from "./optional-budget";
import {
  PresentationMarkupModal,
  type MomentAnnotationDraft,
} from "./presentation-markup-modal";
import type { PlayerRef } from "@remotion/player";
import { PuzzlerPlayer, type ViewedMoment } from "./puzzler-player";
import { sceneMomentLabel } from "./scene-timing";

const costFmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });

const timeOptions: HouseSelectOption[] = [
  { value: "30", label: "30m", detail: "Quick tweak" },
  { value: "45", label: "45m", detail: "Default window" },
  { value: "60", label: "60m", detail: "Standard polish" },
  { value: "90", label: "90m", detail: "Deep visual rework" },
];

const audienceOptions: HouseSelectOption[] = [
  { value: "combined", label: "All perspectives", detail: "Omniscient edit view" },
  { value: "public", label: "Public view", detail: "Read-only audience check" },
];

interface ReferenceImagePill {
  id: string;
  label: string;
  token: string;
  previewDataUrl: string;
}

interface BoundAnnotationDraft extends MomentAnnotationDraft {
  capturedRevision: string;
  capturedSource: PuzzlerSource;
}

interface EditionMutationVars {
  action: "publish" | "discard";
  matchId: string;
  versionDigest: string;
  revisionId: string;
  expectedGeneration: number;
  sourceDigest: string;
}

interface SubmitEditVars {
  matchId: string;
  versionDigest: string;
  baseRevision: string;
  sourceDigest: string;
  generalFeedback?: string;
  annotations: BoundAnnotationDraft[];
  referenceImages: ReferenceImagePill[];
  model?: string;
  reasoning: PuzzlerBuildReasoningEffort;
  maxWorkspaceMinutes: number;
  maxBuildCostUsd?: number;
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Could not read image"));
    reader.readAsDataURL(blob);
  });
}

function findChangedMoments(published?: PuzzlerSource, proposed?: PuzzlerSource): Set<string> {
  if (!published || !proposed) return new Set();
  const baseById = new Map(published.moments.map(m => [m.id, JSON.stringify(m.scene)]));
  const diff = new Set<string>();
  for (const m of proposed.moments) {
    if (baseById.get(m.id) !== JSON.stringify(m.scene)) diff.add(m.id);
  }
  return diff;
}

const badgeToneClasses: Record<string, string> = {
  cyan: "border-cyan-400/35 bg-cyan-400/10 text-cyan-100",
  emerald: "border-emerald-400/35 bg-emerald-400/10 text-emerald-100",
  amber: "border-amber-400/35 bg-amber-400/10 text-amber-100",
  red: "border-red-400/35 bg-red-400/10 text-red-100",
  neutral: "border-white/15 bg-white/5 text-white/75",
};

export function PuzzlerPresentationStudio({
  slug,
  version,
  matches,
  loadingMatches = false,
  builds,
}: {
  slug: string;
  version: PuzzlerVersion;
  matches: PuzzlerRecordingSummary[];
  loadingMatches?: boolean;
  builds: PuzzlerBuild[];
}) {
  const session = useAdminSession();
  const client = useQueryClient();
  const router = useRouter();
  const search = useSearchParams();

  const completedMatches = useMemo(
    () => matches.filter(m => m.status === "completed"),
    [matches],
  );

  const requestedMatchId = search.get("match") ?? "";
  const requestedRevision = search.get("revision") ?? "";
  const requestedMoment = search.get("moment") ?? "";
  const requestedAudience: PreviewAudience = search.get("audience") === "public" ? "public" : "combined";

  const [selectedMatchId, setSelectedMatchId] = useState<string>(
    () => completedMatches.find(m => m.gameId === requestedMatchId)?.gameId ?? completedMatches[0]?.gameId ?? "",
  );
  const [selectedRevision, setSelectedRevision] = useState<string>(requestedRevision);
  const [audience, setAudience] = useState<PreviewAudience>(requestedAudience);
  const [previewScope, setPreviewScope] = useState<"moment" | "full">("full");
  const [comparison, setComparison] = useState<"published" | "proposed">("proposed");
  const [selectedMomentId, setSelectedMomentId] = useState<string>(requestedMoment);
  const [visibleMoment, setVisibleMoment] = useState<ViewedMoment | null>(null);
  const [confirmAction, setConfirmAction] = useState<"publish" | "discard" | null>(null);
  const [startFrame, setStartFrame] = useState<{ key: string; frame: number } | undefined>();
  const playerRef = useRef<PlayerRef | null>(null);
  const appliedRequestedMatchRef = useRef<string>("");

  // Sync match selection when URL params change or completedMatches updates.
  useEffect(() => {
    if (
      requestedMatchId
      && requestedMatchId !== appliedRequestedMatchRef.current
      && completedMatches.some(m => m.gameId === requestedMatchId)
    ) {
      appliedRequestedMatchRef.current = requestedMatchId;
      setSelectedMatchId(requestedMatchId);
    } else if (!completedMatches.some(m => m.gameId === selectedMatchId)) {
      const nextMatchId = completedMatches[0]?.gameId ?? "";
      if (nextMatchId !== selectedMatchId) {
        setSelectedMatchId(nextMatchId);
        setSelectedRevision("");
        setSelectedMomentId("");
        setConfirmAction(null);
      }
    }
  }, [requestedMatchId, completedMatches, selectedMatchId]);

  useEffect(() => {
    if (requestedRevision) {
      setSelectedRevision(requestedRevision);
      setComparison("proposed");
    }
  }, [requestedRevision]);

  useEffect(() => {
    if (requestedMoment) {
      setSelectedMomentId(requestedMoment);
      setPreviewScope("moment");
    }
  }, [requestedMoment]);

  const editionsQuery = useQuery({
    queryKey: ["admin", session.scope, "puzzler-editions", selectedMatchId],
    enabled: Boolean(selectedMatchId),
    queryFn: ({ signal }) => getPresentationEditions(selectedMatchId, signal),
    staleTime: 10_000,
    retry: false,
  });

  const editions = editionsQuery.data;
  const effectiveRevision = useMemo(() => {
    if (!editions) return selectedRevision || "original";
    if (selectedRevision && editions.revisions.some(r => r.id === selectedRevision)) {
      return selectedRevision;
    }
    return editions.active;
  }, [editions, selectedRevision]);

  const selectedEdition: PresentationEdition | undefined = editions?.revisions.find(r => r.id === effectiveRevision);
  const activeEdition: PresentationEdition | undefined = editions?.revisions.find(r => r.id === editions.active);
  const isComparingProposal = Boolean(editions && effectiveRevision !== editions.active);
  const showingPublished = !isComparingProposal || comparison === "published";

  const publishedSourceQuery = useQuery({
    queryKey: ["admin", session.scope, "puzzler-source", selectedMatchId, audience, editions?.active ?? "original"],
    enabled: Boolean(selectedMatchId && editions),
    queryFn: ({ signal }) => getPuzzlerSource(selectedMatchId, audience, signal, editions!.active),
    staleTime: 60_000,
    retry: false,
  });

  const proposedSourceQuery = useQuery({
    queryKey: ["admin", session.scope, "puzzler-source", selectedMatchId, audience, effectiveRevision],
    enabled: Boolean(selectedMatchId && editions && isComparingProposal),
    queryFn: ({ signal }) => getPuzzlerSource(selectedMatchId, audience, signal, effectiveRevision),
    staleTime: 60_000,
    retry: false,
  });

  const activeSource: PuzzlerSource | undefined = showingPublished
    ? publishedSourceQuery.data
    : (proposedSourceQuery.data ?? publishedSourceQuery.data);
  const displayedRevision = showingPublished
    ? (editions?.active ?? "original")
    : (proposedSourceQuery.data ? effectiveRevision : (editions?.active ?? "original"));

  const differences = useMemo(
    () => findChangedMoments(publishedSourceQuery.data, proposedSourceQuery.data),
    [publishedSourceQuery.data, proposedSourceQuery.data],
  );

  // Keep selectedMomentId valid for activeSource.
  const currentMoment = useMemo(() => {
    if (!activeSource?.moments.length) return undefined;
    if (previewScope === "full" && visibleMoment) {
      const playing = activeSource.moments.find(m => m.id === visibleMoment.momentId);
      if (playing) return playing;
    }
    return activeSource.moments.find(m => m.id === selectedMomentId) ?? activeSource.moments[0];
  }, [activeSource, previewScope, visibleMoment, selectedMomentId]);

  // --- Builder models for bottom composer ---
  const buildsListQuery = useQuery({
    queryKey: ["admin", session.scope, "puzzler-builds"],
    queryFn: ({ signal }) => apiFetch<PuzzlerBuildList>(buildsPath, { signal }),
    staleTime: 15_000,
    retry: false,
  });

  const eligibleModels = useMemo(
    () => buildsListQuery.data?.eligibleModels ?? [],
    [buildsListQuery.data?.eligibleModels],
  );
  const defaultRenderModel = buildsListQuery.data?.defaultModels?.rendering
    ?? eligibleModels.find(m => m.modelId.includes("astra"))?.catalogId
    ?? eligibleModels[0]?.catalogId
    ?? "";

  // --- Bottom Agent Composer & Annotation Pills state (preserved across playback & moment switches!) ---
  const [annotations, setAnnotations] = useState<BoundAnnotationDraft[]>([]);
  const [referenceImages, setReferenceImages] = useState<ReferenceImagePill[]>([]);
  const [generalNote, setGeneralNote] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [reasoning, setReasoning] = useState<PuzzlerBuildReasoningEffort>("medium");
  const [workspaceMinutes, setWorkspaceMinutes] = useState("45");
  const [budget, setBudget] = useState("");
  const [uploadingRef, setUploadingRef] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [markupModalState, setMarkupModalState] = useState<{
    momentId: string;
    source: PuzzlerSource;
    revision: string;
    editing?: BoundAnnotationDraft;
  } | null>(null);
  const refFileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const uploadSeqRef = useRef(0);
  const activeUploadsRef = useRef(0);
  const studioContextRef = useRef({ matchId: selectedMatchId, versionDigest: version.digest });
  useEffect(() => {
    studioContextRef.current = { matchId: selectedMatchId, versionDigest: version.digest };
  }, [selectedMatchId, version.digest]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const effectiveModel = selectedModel || defaultRenderModel;

  // Reset collected annotations, reference uploads & confirmation dialogs when switching to a different match.
  const matchContextKey = `${selectedMatchId}:${displayedRevision}`;
  const prevMatchIdRef = useRef(selectedMatchId);
  useEffect(() => {
    if (prevMatchIdRef.current && prevMatchIdRef.current !== selectedMatchId) {
      uploadSeqRef.current++;
      activeUploadsRef.current = 0;
      setUploadingRef(false);
      setAnnotations([]);
      setReferenceImages([]);
      setComposerError(null);
      setConfirmAction(null);
      setMarkupModalState(null);
    }
    prevMatchIdRef.current = selectedMatchId;
  }, [selectedMatchId]);

  // --- Publish / Discard mutations (keyed strictly by immutable originating match & version vars) ---
  const editionMutation = useMutation({
    mutationFn: async (vars: EditionMutationVars) =>
      updatePresentation(vars.matchId, vars.action, {
        revisionId: vars.revisionId,
        expectedGeneration: vars.expectedGeneration,
        expectedVersionDigest: vars.versionDigest,
        sourceDigest: vars.sourceDigest,
      }),
    onSuccess: (updated, vars) => {
      if (updated.versionDigest === vars.versionDigest) {
        client.setQueryData(["admin", session.scope, "puzzler-editions", vars.matchId], updated);
      }
      const stillCurrent =
        mountedRef.current
        && studioContextRef.current.matchId === vars.matchId
        && studioContextRef.current.versionDigest === vars.versionDigest;
      if (!stillCurrent) return;
      setConfirmAction(null);
      if (vars.action === "discard") {
        setSelectedRevision(updated.active);
        setComparison("published");
      } else {
        setSelectedRevision(updated.active);
      }
    },
  });

  // --- Start unified Codex presentation edit session ---
  const submitEditMutation = useMutation({
    mutationFn: async (vars: SubmitEditVars) =>
      createPresentationEdit({
        requestId: crypto.randomUUID(),
        gameId: vars.matchId,
        versionDigest: vars.versionDigest,
        baseRevision: vars.baseRevision,
        sourceDigest: vars.sourceDigest,
        audience: "combined",
        ...(vars.generalFeedback ? { generalFeedback: vars.generalFeedback } : {}),
        ...(vars.annotations.length > 0
          ? {
              annotations: vars.annotations.map(a => ({
                momentId: a.momentId,
                ordinal: a.ordinal,
                label: a.label,
                note: a.note,
                ...(a.markupToken ? { markupToken: a.markupToken } : {}),
              })),
            }
          : {}),
        ...(vars.referenceImages.length > 0
          ? {
              referenceImages: vars.referenceImages.map(img => ({
                label: img.label,
                token: img.token,
              })),
            }
          : {}),
        ...(vars.model ? { model: vars.model } : {}),
        reasoning: vars.reasoning,
        maxWorkspaceMinutes: vars.maxWorkspaceMinutes,
        ...(vars.maxBuildCostUsd !== undefined ? { maxBuildCostUsd: vars.maxBuildCostUsd } : {}),
      }),
    onSuccess: (created, vars) => {
      void client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-builds"] });
      const stillCurrent =
        mountedRef.current
        && studioContextRef.current.matchId === vars.matchId
        && studioContextRef.current.versionDigest === vars.versionDigest;
      if (!stillCurrent) return;
      setAnnotations([]);
      setReferenceImages([]);
      setGeneralNote("");
      setComposerError(null);
      router.push(`/admin/puzzler/builds/${encodeURIComponent(created.id)}`);
    },
    onError: (err, vars) => {
      const stillCurrent =
        mountedRef.current
        && studioContextRef.current.matchId === vars.matchId
        && studioContextRef.current.versionDigest === vars.versionDigest;
      if (!stillCurrent) return;
      setComposerError(err instanceof Error ? err.message : "Could not start presentation edit.");
    },
  });

  const triggerEditionMutation = (action: "publish" | "discard") => {
    if (!editions || !selectedEdition || !proposedSourceQuery.data || editions.versionDigest !== version.digest) {
      setComposerError("Load the proposed revision before publishing.");
      return;
    }
    editionMutation.mutate({
      action,
      matchId: selectedMatchId,
      versionDigest: version.digest,
      revisionId: selectedEdition.id,
      expectedGeneration: editions.generation,
      sourceDigest: proposedSourceQuery.data.sourceDigest,
    });
  };

  const canSubmitEdit =
    Boolean(activeSource && editions && editions.versionDigest === version.digest)
    && audience === "combined"
    && !submitEditMutation.isPending
    && !uploadingRef
    && (annotations.length > 0 || generalNote.trim().length > 0);

  const triggerSubmitEdit = () => {
    if (uploadingRef || activeUploadsRef.current > 0) {
      setComposerError("Wait for reference image uploads to finish before submitting.");
      return;
    }
    if (!activeSource || !editions || editions.versionDigest !== version.digest) {
      setComposerError("Select a completed match first.");
      return;
    }
    if (audience !== "combined") {
      setComposerError("Switch to All perspectives to submit presentation edits.");
      return;
    }
    const trimmedGeneral = generalNote.trim();
    if (!trimmedGeneral && annotations.length === 0) {
      setComposerError("Annotate a moment or enter instructions before sending.");
      return;
    }
    let maxBuildCostUsd: number | undefined;
    try {
      maxBuildCostUsd = optionalBudgetUsd(budget, "build");
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : "Invalid build budget.");
      return;
    }
    // Bind edits containing annotations to the exact source revision/digest from which those
    // annotations were captured so an in-flight proposal hydration never mismatches markup vs baseRevision.
    const boundBaseRevision = annotations[0]?.capturedRevision ?? displayedRevision;
    const boundSourceDigest = annotations[0]?.capturedSource.sourceDigest ?? activeSource.sourceDigest;
    setComposerError(null);
    submitEditMutation.mutate({
      matchId: selectedMatchId,
      versionDigest: version.digest,
      baseRevision: boundBaseRevision,
      sourceDigest: boundSourceDigest,
      ...(trimmedGeneral ? { generalFeedback: trimmedGeneral } : {}),
      annotations: annotations.slice(),
      referenceImages: referenceImages.slice(),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      reasoning,
      maxWorkspaceMinutes: Number(workspaceMinutes) || 45,
      ...(maxBuildCostUsd !== undefined ? { maxBuildCostUsd } : {}),
    });
  };

  const handleAttachRefFile = async (file: File) => {
    const originSeq = uploadSeqRef.current;
    const originMatchId = selectedMatchId;
    const originVersionDigest = version.digest;
    activeUploadsRef.current++;
    setUploadingRef(true);
    setComposerError(null);
    try {
      const [uploaded, previewDataUrl] = await Promise.all([
        uploadPresentationAttachment(file),
        readBlobAsDataUrl(file),
      ]);
      const stillCurrent =
        mountedRef.current
        && uploadSeqRef.current === originSeq
        && studioContextRef.current.matchId === originMatchId
        && studioContextRef.current.versionDigest === originVersionDigest;
      if (!stillCurrent) return;
      setReferenceImages(prev => [
        ...prev,
        {
          id: crypto.randomUUID(),
          label: file.name || `Reference ${prev.length + 1}`,
          token: uploaded.token,
          previewDataUrl,
        },
      ]);
    } catch (err) {
      const stillCurrent =
        mountedRef.current
        && uploadSeqRef.current === originSeq
        && studioContextRef.current.matchId === originMatchId
        && studioContextRef.current.versionDigest === originVersionDigest;
      if (!stillCurrent) return;
      setComposerError(err instanceof Error ? err.message : "Could not upload reference image.");
    } finally {
      if (
        mountedRef.current
        && uploadSeqRef.current === originSeq
        && studioContextRef.current.matchId === originMatchId
        && studioContextRef.current.versionDigest === originVersionDigest
      ) {
        activeUploadsRef.current = Math.max(0, activeUploadsRef.current - 1);
        if (activeUploadsRef.current === 0) {
          setUploadingRef(false);
        }
      }
    }
  };

  const handleComposerPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imgItem = items.find(item => item.type.startsWith("image/"));
    if (!imgItem) return;
    const file = imgItem.getAsFile();
    if (file) {
      e.preventDefault();
      void handleAttachRefFile(file);
    }
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (canSubmitEdit && activeUploadsRef.current === 0) {
        triggerSubmitEdit();
      }
    }
  };

  const openAnnotateCurrentMoment = () => {
    if (!currentMoment || !activeSource) return;
    if (
      annotations.length > 0
      && (annotations[0]!.capturedRevision !== displayedRevision
        || annotations[0]!.capturedSource.sourceDigest !== activeSource.sourceDigest)
    ) {
      setComposerError(
        `Existing annotations are bound to edition "${annotations[0]!.capturedRevision}". Submit or remove them before annotating "${displayedRevision}".`,
      );
      return;
    }
    const existing = annotations.find(
      a =>
        a.momentId === currentMoment.id
        && a.capturedRevision === displayedRevision
        && a.capturedSource.sourceDigest === activeSource.sourceDigest,
    );
    setComposerError(null);
    setMarkupModalState({
      momentId: currentMoment.id,
      source: existing?.capturedSource ?? activeSource,
      revision: existing?.capturedRevision ?? displayedRevision,
      editing: existing,
    });
  };

  const handleSaveAnnotation = (draft: MomentAnnotationDraft) => {
    const capturedRevision = markupModalState?.revision ?? displayedRevision;
    const capturedSource = markupModalState?.source ?? activeSource;
    if (!capturedSource) {
      setMarkupModalState(null);
      return;
    }
    if (
      annotations.length > 0
      && (annotations[0]!.capturedRevision !== capturedRevision
        || annotations[0]!.capturedSource.sourceDigest !== capturedSource.sourceDigest)
    ) {
      setMarkupModalState(null);
      setComposerError(
        `Existing annotations are bound to edition "${annotations[0]!.capturedRevision}". Submit or remove them before adding annotations for "${capturedRevision}".`,
      );
      return;
    }
    const boundDraft: BoundAnnotationDraft = {
      ...draft,
      capturedRevision,
      capturedSource,
    };
    setAnnotations(prev => {
      if (
        prev.length > 0
        && (prev[0]!.capturedRevision !== capturedRevision
          || prev[0]!.capturedSource.sourceDigest !== capturedSource.sourceDigest)
      ) {
        return prev;
      }
      const idx = prev.findIndex(item => item.id === boundDraft.id || item.momentId === boundDraft.momentId);
      if (idx >= 0) {
        const next = prev.slice();
        next[idx] = boundDraft;
        return next;
      }
      return [...prev, boundDraft];
    });
    setMarkupModalState(null);
    setComposerError(null);
  };

  const presentationSessions = useMemo(
    () => builds.filter(b => b.kind === "presentation_edit" && b.versionDigest === version.digest),
    [builds, version.digest],
  );

  const annotatedMomentIds = useMemo(() => new Set(annotations.map(a => a.momentId)), [annotations]);

  const matchOptions: HouseSelectOption[] = useMemo(
    () =>
      completedMatches.map((m, idx) => ({
        value: m.gameId,
        label: m.name || `Match ${completedMatches.length - idx} · ${new Date(m.createdAt).toLocaleDateString()}`,
        detail: `${new Date(m.createdAt).toLocaleString()}${typeof m.head === "number" ? ` · ${m.head} events` : ""}`,
      })),
    [completedMatches],
  );

  const editionOptions: HouseSelectOption[] = useMemo(
    () =>
      (editions?.revisions ?? []).map(rev => ({
        value: rev.id,
        label: rev.label,
        badge: rev.published ? "Published" : rev.everPublished ? "Previous" : "Proposal",
        badgeTone: rev.published ? "emerald" : rev.everPublished ? "neutral" : "cyan",
      })),
    [editions],
  );

  const modelOptions = useMemo(
    () =>
      eligibleModels.map(m => ({
        value: m.catalogId,
        label: m.displayName,
        detail: m.rateCard ? modelRateLabel(m.rateCard) : m.modelId,
      })),
    [eligibleModels],
  );

  if (editionsQuery.isError && accessDenied(editionsQuery.error)) {
    return <p role="alert" className="text-sm text-red-200">Puzzler access changed. Refresh to verify permissions.</p>;
  }

  if (completedMatches.length === 0) {
    return (
      <section className="space-y-3 rounded-xl border border-white/10 bg-white/[0.02] p-6 text-sm text-white/75">
        <h2 className="text-base font-medium text-white">Presentation Studio</h2>
        {loadingMatches ? (
          <p role="status" className="text-white/60">Loading match recordings…</p>
        ) : (
          <p>
            Run and complete at least one match of <strong>{version.title} v{version.version}</strong> first so you can
            scrub moments, mark up frames, and iterate on the presentation with Codex.
          </p>
        )}
      </section>
    );
  }

  const modalMoment = markupModalState
    ? markupModalState.source.moments.find(m => m.id === markupModalState.momentId)
    : undefined;

  return (
    <div className="space-y-5">
      {/* Top compact studio toolbar — zero raw HTML <select> */}
      <div className="flex flex-wrap items-end justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.02] p-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="w-64">
            <HouseSelect
              label="Completed match"
              value={selectedMatchId}
              options={matchOptions}
              onChange={next => {
                setSelectedMatchId(next);
                setSelectedRevision("");
                setSelectedMomentId("");
                setConfirmAction(null);
              }}
            />
          </div>
          {editionOptions.length > 0 && (
            <div className="w-56">
              <HouseSelect
                label="Edition"
                value={effectiveRevision}
                options={editionOptions}
                onChange={next => {
                  setSelectedRevision(next);
                  setComparison("proposed");
                  setConfirmAction(null);
                }}
              />
            </div>
          )}
          <div className="w-44">
            <HouseSelect
              label="Audience"
              value={audience}
              options={audienceOptions}
              onChange={next => setAudience(next as PreviewAudience)}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Preview scope" className="inline-flex rounded-lg border border-white/15 bg-black/40 p-0.5 text-xs">
            <button
              type="button"
              aria-pressed={previewScope === "moment"}
              onClick={() => {
                setStartFrame(undefined);
                if (currentMoment) setSelectedMomentId(currentMoment.id);
                setPreviewScope("moment");
              }}
              className={`rounded-md px-2.5 py-1 font-medium transition ${
                previewScope === "moment" ? "bg-white/15 text-white" : "text-white/65 hover:text-white"
              }`}
            >
              Single moment
            </button>
            <button
              type="button"
              aria-pressed={previewScope === "full"}
              onClick={() => {
                setStartFrame(undefined);
                setPreviewScope("full");
              }}
              className={`rounded-md px-2.5 py-1 font-medium transition ${
                previewScope === "full" ? "bg-white/15 text-white" : "text-white/65 hover:text-white"
              }`}
            >
              Full match{activeSource ? ` (${activeSource.moments.length})` : ""}
            </button>
          </div>

          {isComparingProposal && (
            <div role="group" aria-label="Compare editions" className="inline-flex rounded-lg border border-cyan-400/30 bg-cyan-500/[0.06] p-0.5 text-xs">
              <button
                type="button"
                aria-pressed={showingPublished}
                onClick={() => {
                  setStartFrame({ key: matchContextKey, frame: playerRef.current?.getCurrentFrame() ?? 0 });
                  setComparison("published");
                }}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  showingPublished ? "bg-white/15 text-white" : "text-white/65 hover:text-white"
                }`}
              >
                Published
              </button>
              <button
                type="button"
                aria-pressed={!showingPublished}
                onClick={() => {
                  setStartFrame({ key: matchContextKey, frame: playerRef.current?.getCurrentFrame() ?? 0 });
                  setComparison("proposed");
                }}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  !showingPublished ? "bg-cyan-400/25 text-cyan-100" : "text-white/65 hover:text-white"
                }`}
              >
                Proposed ({selectedEdition?.id})
              </button>
            </div>
          )}

          {selectedEdition?.buildId && (
            <Link
              href={`/admin/puzzler/builds/${encodeURIComponent(selectedEdition.buildId)}`}
              className="rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1.5 text-xs text-cyan-200 hover:border-cyan-400/40 hover:text-white"
            >
              Open session ↗
            </Link>
          )}
        </div>
      </div>

      {/* Proposal publish/discard banner when inspecting a non-active revision */}
      {isComparingProposal && selectedEdition && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-cyan-400/30 bg-cyan-500/[0.07] px-4 py-3 text-sm">
          <div className="space-y-0.5">
            <p className="font-medium text-white">
              Reviewing {selectedEdition.label} · {differences.size} changed {differences.size === 1 ? "moment" : "moments"}
            </p>
            <p className="text-xs text-white/65">
              Publishing replaces &ldquo;{activeEdition?.label ?? "Original"}&rdquo; across past and future matches of {version.title}.
            </p>
          </div>
          {audience !== "combined" ? (
            <span className="text-xs text-amber-200">Switch to All perspectives to publish</span>
          ) : confirmAction ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={editionMutation.isPending}
                onClick={() => triggerEditionMutation(confirmAction)}
                className={
                  confirmAction === "discard"
                    ? "rounded-md border border-red-400/40 bg-red-500/20 px-3 py-1.5 text-xs font-medium text-red-100 hover:bg-red-500/30"
                    : "influence-button-primary rounded-md px-3 py-1.5 text-xs font-medium"
                }
              >
                {editionMutation.isPending
                  ? "Saving…"
                  : confirmAction === "discard"
                    ? "Confirm discard"
                    : selectedEdition.everPublished
                      ? "Confirm restore"
                      : "Confirm publish"}
              </button>
              <button
                type="button"
                onClick={() => setConfirmAction(null)}
                className="text-xs text-white/70 underline hover:text-white"
              >
                Cancel
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={showingPublished || !proposedSourceQuery.data}
                onClick={() => setConfirmAction("publish")}
                className="influence-button-primary rounded-md px-3 py-1.5 text-xs font-medium disabled:opacity-45"
              >
                {selectedEdition.everPublished ? "Restore edition" : "Publish proposal"}
              </button>
              {!selectedEdition.everPublished && (
                <button
                  type="button"
                  onClick={() => setConfirmAction("discard")}
                  className="rounded-md border border-white/15 px-3 py-1.5 text-xs text-red-200 hover:border-red-400/40 hover:bg-red-500/10"
                >
                  Discard
                </button>
              )}
            </div>
          )}
          {editionMutation.isError && editionMutation.variables?.matchId === selectedMatchId && (
            <p role="alert" className="w-full text-xs text-red-200">
              {editionMutation.error instanceof Error ? editionMutation.error.message : "Could not update edition."}
            </p>
          )}
        </div>
      )}

      {/* Full-width live player — zero side rails */}
      <div className="overflow-hidden rounded-xl border border-white/12 bg-black">
        {!activeSource ? (
          <div className="flex aspect-video w-full items-center justify-center text-sm text-white/60" role="status">
            {publishedSourceQuery.isError || proposedSourceQuery.isError
              ? "Could not load match replay for this edition."
              : "Loading match presentation…"}
          </div>
        ) : previewScope === "full" ? (
          <PuzzlerPlayer
            source={activeSource}
            playerRef={playerRef}
            initialFrame={startFrame?.key === matchContextKey ? startFrame.frame : 0}
            onMoment={setVisibleMoment}
          />
        ) : currentMoment ? (
          <PuzzlerPlayer
            source={activeSource}
            selectedIds={[currentMoment.id]}
            playerRef={playerRef}
            initialFrame={startFrame?.key === matchContextKey ? startFrame.frame : 0}
            onMoment={setVisibleMoment}
          />
        ) : null}
      </div>

      {/* Horizontal moment strip + Annotate button */}
      {activeSource && activeSource.moments.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto pb-1">
            {activeSource.moments.map(moment => {
              const isSelected = currentMoment?.id === moment.id;
              const isAnnotated = annotatedMomentIds.has(moment.id);
              const isChanged = differences.has(moment.id);
              const label = sceneMomentLabel(moment, activeSource);
              return (
                <button
                  key={moment.id}
                  type="button"
                  onClick={() => {
                    setStartFrame(undefined);
                    setSelectedMomentId(moment.id);
                    setPreviewScope("moment");
                  }}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition ${
                    isSelected
                      ? "border-cyan-400/60 bg-cyan-500/20 font-medium text-white"
                      : "border-white/12 bg-white/[0.03] text-white/70 hover:border-white/25 hover:text-white"
                  }`}
                >
                  <span className="font-mono text-[10px] text-white/50">#{moment.ordinal}</span>
                  <span className="max-w-[140px] truncate">{label}</span>
                  {isAnnotated && <span className="size-1.5 rounded-full bg-emerald-400" title="Annotated" />}
                  {!isAnnotated && isChanged && <span className="size-1.5 rounded-full bg-amber-300" title="Changed in proposal" />}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            disabled={!currentMoment || audience !== "combined"}
            onClick={openAnnotateCurrentMoment}
            className="shrink-0 rounded-lg border border-cyan-400/45 bg-cyan-500/15 px-3 py-1.5 text-xs font-medium text-cyan-100 transition hover:bg-cyan-500/25 disabled:opacity-40"
          >
            {currentMoment && annotatedMomentIds.has(currentMoment.id)
              ? `Edit annotation (#${currentMoment.ordinal})`
              : `Annotate & mark up (#${currentMoment?.ordinal ?? 1})`}
          </button>
        </div>
      )}

      {/* Bottom Agent Composer Bar — annotation pills + prompt + model/reasoning/time/budget */}
      <section aria-label="Presentation edit composer" className="rounded-xl border border-white/15 bg-[#0e1018] p-3.5 shadow-lg">
        {/* Annotation & reference image pills row */}
        {(annotations.length > 0 || referenceImages.length > 0) && (
          <div className="mb-2.5 flex flex-wrap items-center gap-2" aria-label="Attached annotations">
            {annotations.map(ann => (
              <div
                key={ann.id}
                className="group inline-flex max-w-xs items-center gap-1.5 rounded-full border border-cyan-400/35 bg-cyan-500/[0.09] py-1 pl-1.5 pr-2 text-xs text-cyan-50 transition hover:border-cyan-300/60"
              >
                <button
                  type="button"
                  onClick={() =>
                    setMarkupModalState({
                      momentId: ann.momentId,
                      source: ann.capturedSource,
                      revision: ann.capturedRevision,
                      editing: ann,
                    })
                  }
                  className="inline-flex min-w-0 items-center gap-2 text-left"
                  title="Click to edit annotation or markup"
                >
                  {ann.previewDataUrl ? (
                    <img
                      src={ann.previewDataUrl}
                      alt={`Markup for moment ${ann.ordinal}`}
                      className="h-5 w-9 shrink-0 rounded border border-white/20 object-cover"
                    />
                  ) : (
                    <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-cyan-400/25 font-mono text-[10px] font-semibold text-cyan-100">
                      #{ann.ordinal}
                    </span>
                  )}
                  <span className="truncate font-medium">#{ann.ordinal}</span>
                  <span className="truncate text-white/75">{ann.note}</span>
                </button>
                <button
                  type="button"
                  aria-label={`Remove annotation for moment ${ann.ordinal}`}
                  onClick={() => setAnnotations(prev => prev.filter(item => item.id !== ann.id))}
                  className="ml-0.5 rounded-full px-1 text-white/55 hover:bg-white/15 hover:text-white"
                >
                  ×
                </button>
              </div>
            ))}
            {referenceImages.map(img => (
              <div
                key={img.id}
                className="inline-flex max-w-[200px] items-center gap-1.5 rounded-full border border-white/20 bg-white/[0.05] py-1 pl-1.5 pr-2 text-xs text-white/85"
              >
                <img
                  src={img.previewDataUrl}
                  alt={img.label}
                  className="h-5 w-8 shrink-0 rounded border border-white/15 object-cover"
                />
                <span className="truncate">{img.label}</span>
                <button
                  type="button"
                  aria-label={`Remove ${img.label}`}
                  onClick={() => setReferenceImages(prev => prev.filter(item => item.id !== img.id))}
                  className="ml-0.5 rounded-full px-1 text-white/55 hover:bg-white/15 hover:text-white"
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}

        <textarea
          rows={3}
          maxLength={12000}
          disabled={audience !== "combined" || submitEditMutation.isPending}
          value={generalNote}
          onInput={e => { setGeneralNote(e.currentTarget.value); setComposerError(null); }}
          onChange={e => { setGeneralNote(e.target.value); setComposerError(null); }}
          onPaste={handleComposerPaste}
          onKeyDown={handleComposerKeyDown}
          placeholder={
            audience !== "combined"
              ? "Switch to All perspectives above to edit the presentation."
              : annotations.length > 0
                ? "Add overall guidance to go with your collected moment annotations (Enter to send · Shift+Enter for newline · Cmd+V to paste reference image)…"
                : "Describe presentation changes across the game, or click Annotate above to mark up specific moments (Enter to send · Shift+Enter for newline)…"
          }
          className="block w-full resize-none bg-transparent text-sm leading-relaxed text-white placeholder:text-white/40 focus:outline-none disabled:opacity-50"
        />

        {composerError && <p role="alert" className="mt-2 text-xs text-red-200">{composerError}</p>}

        {/* Composer footer controls */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={refFileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={e => {
                const file = e.target.files?.[0];
                if (file) void handleAttachRefFile(file);
                e.currentTarget.value = "";
              }}
            />
            <button
              type="button"
              disabled={uploadingRef || audience !== "combined"}
              onClick={() => refFileInputRef.current?.click()}
              className="rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1.5 text-xs text-white/75 hover:border-white/30 hover:text-white disabled:opacity-40"
              title="Attach a reference image (or paste with Cmd+V)"
            >
              {uploadingRef ? "Uploading…" : "+ Image"}
            </button>

            {modelOptions.length > 0 && (
              <div className="w-56">
                <ModelCombobox
                  label="Presentation authoring model"
                  hideLabel
                  options={modelOptions}
                  value={effectiveModel}
                  disabled={submitEditMutation.isPending}
                  onChange={setSelectedModel}
                />
              </div>
            )}

            <div className="w-32">
              <HouseSelect
                ariaLabel="Reasoning effort"
                value={reasoning}
                options={reasoningOptions}
                disabled={submitEditMutation.isPending}
                onChange={next => setReasoning(next as PuzzlerBuildReasoningEffort)}
              />
            </div>

            <div className="w-24">
              <HouseSelect
                ariaLabel="Workspace time limit"
                value={workspaceMinutes}
                options={timeOptions}
                disabled={submitEditMutation.isPending}
                onChange={setWorkspaceMinutes}
              />
            </div>

            <input
              type="text"
              inputMode="decimal"
              aria-label="Optional soft budget USD"
              value={budget}
              onChange={e => setBudget(e.target.value)}
              placeholder="USD cap"
              className="w-24 rounded-md border border-white/15 bg-[#111720] px-2.5 py-1.5 text-xs text-white placeholder:text-white/35 focus:border-cyan-400/50 focus:outline-none"
            />
          </div>

          <button
            type="button"
            disabled={!canSubmitEdit}
            onClick={() => triggerSubmitEdit()}
            className="influence-button-primary rounded-lg px-4 py-2 text-xs font-semibold disabled:opacity-40"
          >
            {submitEditMutation.isPending
              ? "Starting session…"
              : annotations.length > 0
                ? `Update presentation (${annotations.length} ${annotations.length === 1 ? "annotation" : "annotations"}) →`
                : "Update presentation →"}
          </button>
        </div>
      </section>

      {/* Presentation Edit Sessions history */}
      <section aria-label="Presentation edit sessions" className="space-y-2 border-t border-white/10 pt-4">
        <h3 className="text-xs font-semibold uppercase tracking-[0.18em] text-white/55">
          Presentation edit sessions ({presentationSessions.length})
        </h3>
        {presentationSessions.length === 0 ? (
          <p className="text-xs text-white/50">
            No presentation edit sessions yet for v{version.version}. Annotate moments above or enter instructions to start one.
          </p>
        ) : (
          <div className="divide-y divide-white/10 rounded-xl border border-white/10 bg-white/[0.02]">
            {presentationSessions.map(build => {
              const tone = stageBadgeTone(build.stage);
              const revId = build.presentationEdit?.revisionId;
              const annCount = build.presentationEdit?.annotationCount ?? 0;
              return (
                <div
                  key={build.id}
                  role="link"
                  tabIndex={0}
                  onClick={() => router.push(`/admin/puzzler/builds/${encodeURIComponent(build.id)}`)}
                  onKeyDown={e => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      router.push(`/admin/puzzler/builds/${encodeURIComponent(build.id)}`);
                    }
                  }}
                  className="flex cursor-pointer flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm transition hover:bg-white/[0.04]"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-medium text-white">{buildDisplayName(build)}</span>
                      <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${badgeToneClasses[tone] ?? badgeToneClasses.neutral}`}>
                        {isActiveBuild(build) && <span className="size-1.5 animate-pulse rounded-full bg-current" />}
                        {stageLabels[build.stage]}
                      </span>
                      {revId && (
                        <span className="rounded border border-emerald-400/35 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[11px] text-emerald-100">
                          {revId}
                        </span>
                      )}
                    </div>
                    <p className="truncate text-xs text-white/55">
                      {new Date(build.createdAt).toLocaleString()}
                      {annCount > 0 ? ` · ${annCount} ${annCount === 1 ? "annotation" : "annotations"}` : ""}
                      {build.estimatedCostUsd > 0 ? ` · ${costFmt.format(build.estimatedCostUsd)}` : ""}
                    </p>
                  </div>
                  {revId && (
                    <Link
                      href={presentationStudioPath(slug, {
                        version: version.digest,
                        match: build.presentationEdit?.gameId ?? selectedMatchId,
                        revision: revId,
                      })}
                      onClick={e => {
                        e.stopPropagation();
                        setSelectedRevision(revId);
                        setComparison("proposed");
                      }}
                      className="rounded-md border border-cyan-400/35 bg-cyan-500/10 px-2.5 py-1 text-xs font-medium text-cyan-100 hover:bg-cyan-500/20"
                    >
                      Review {revId}
                    </Link>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Interactive Markup Modal (pinned to the exact displayed source & revision captured on open) */}
      {markupModalState && modalMoment && (
        <PresentationMarkupModal
          gameId={selectedMatchId}
          source={markupModalState.source}
          moment={modalMoment}
          momentLabel={sceneMomentLabel(modalMoment, markupModalState.source)}
          revision={markupModalState.revision}
          audience={audience}
          initial={markupModalState.editing}
          onSave={handleSaveAnnotation}
          onClose={() => setMarkupModalState(null)}
        />
      )}
    </div>
  );
}
