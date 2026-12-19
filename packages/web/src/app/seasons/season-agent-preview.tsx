"use client";
/* eslint-disable @next/next/no-img-element -- Existing account image URLs and local assets. */
import { useState } from "react";
import { useAgentAvatarUrl } from "@/components/agent-avatar";
import type { SavedAgent } from "@/lib/api";
import styles from "./seasons.module.css";

export function SeasonAgentPreview({agent, loading = false}: {agent?: SavedAgent; loading?: boolean}) {
  const [failed, setFailed] = useState<string[]>([]);
  const resolveAvatar = useAgentAvatarUrl();
  if (loading && !agent) {
    return (
      <div className={styles.agentArtLoading} aria-hidden="true" data-testid="season-agent-preview-loading">
        <span className={styles.agentSilhouette} />
      </div>
    );
  }
  if (!agent) return <div className={styles.emptyPortrait}><span role="img" aria-label="Choose your first agent">?</span></div>;
  const resolve = (url: string | null | undefined) => resolveAvatar(url, agent.personaKey ?? "", agent.name, agent.personaKey);
  const displayAvatarUrl = agent.transparentAvatarUrl ?? agent.avatarUrl;
  const candidates = [
    ...(agent.transparentBodyUrl ? [{src:resolve(agent.transparentBodyUrl),body:true}] : []),
    ...(displayAvatarUrl ? [{src:resolve(displayAvatarUrl),body:false}] : []),
    {src:resolve(null),body:false},
  ];
  const image = candidates.find(item => !failed.includes(item.src));
  return <div className={styles.agentArt} data-testid="season-agent-preview">
    {image ? <img key={image.src} src={image.src} alt={agent.name} className={image.body ? styles.fullBody : styles.headshot}
      onError={() => setFailed(previous => [...previous, image.src])} />
      : <span role="img" aria-label={`${agent.name}: image unavailable`}>{agent.name.charAt(0)}</span>}
  </div>;
}
