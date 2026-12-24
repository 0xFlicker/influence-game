"use client";

import { useState, type ReactNode } from "react";
import type { PublicHomepageScenesSnapshot } from "@/lib/api";
import { HomepageAiBar } from "./homepage-ai-bar";
import { HomepageBroadcastStage } from "./homepage-broadcast-stage";

export function HomepageHeroInteractive({
  initialScenes,
  children,
}: {
  initialScenes: PublicHomepageScenesSnapshot | null;
  children?: ReactNode;
}) {
  const [transitioning, setTransitioning] = useState(false);

  return (
    <>
      <HomepageBroadcastStage
        initialScenes={initialScenes}
        transitioning={transitioning}
      />
      {children}
      <HomepageAiBar
        onTransitionStart={() => setTransitioning(true)}
        onTransitionCancel={() => setTransitioning(false)}
      />
    </>
  );
}
