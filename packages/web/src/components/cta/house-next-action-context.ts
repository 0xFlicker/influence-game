"use client";

import { createContext, useContext } from "react";
import type {
  AccountNextActionSummary,
  OwnerLearningEligibleInputs,
} from "@/lib/api";
import type {
  PushEnvironment,
  SubscribeBrowserPushResult,
} from "@/lib/browser-notifications";
import type { UserProductionTasksResponse } from "@/lib/production-upgrade-api";
import type { HouseNextAction } from "./house-next-action-model";

export interface HouseNextActionContextValue {
  authenticated: boolean;
  summary: AccountNextActionSummary | null;
  eligibleReview: OwnerLearningEligibleInputs | null;
  productionTasks: UserProductionTasksResponse | null;
  pushEnv: PushEnvironment;
  currentBrowserSubscribed: boolean;
  vapidPublicKey: string;
  selectAction: (options: { placement: "inline" | "dock"; contextGameId?: string }) => HouseNextAction | null;
  enablePush: () => Promise<SubscribeBrowserPushResult>;
  endPushRecovery: () => void;
  dismissAction: (action: HouseNextAction) => void;
  refresh: () => void;
  openProductionTasks: () => void;
  openProfileOnboarding: (() => void) | null;
}

export const HouseNextActionContext = createContext<HouseNextActionContextValue | null>(null);

export function useHouseNextAction(): HouseNextActionContextValue | null {
  return useContext(HouseNextActionContext);
}
