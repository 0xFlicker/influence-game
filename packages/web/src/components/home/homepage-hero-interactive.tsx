"use client";

import { useState } from "react";
import type { PublicHomepageScenesSnapshot } from "@/lib/api";
import { HomepageAiBar } from "./homepage-ai-bar";
import { HomepageBroadcastStage } from "./homepage-broadcast-stage";

export function HomepageHeroInteractive({
  initialScenes,
}: {
  initialScenes: PublicHomepageScenesSnapshot | null;
}) {
  const [transitioning, setTransitioning] = useState(false);

  return (
    <div>
      <HomepageBroadcastStage
        initialScenes={initialScenes}
        transitioning={transitioning}
      />
      <HomepageAiBar
        onTransitionStart={() => setTransitioning(true)}
        onTransitionCancel={() => setTransitioning(false)}
      />
    </div>
  );
}
