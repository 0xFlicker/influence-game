import { apiFetch } from "./transport";

export type GameResultsNotificationMode = "off" | "all" | "top_3" | "wins_only";

export interface NotificationPreferences {
  browserPushEnabled: boolean;
  gameResultsMode: GameResultsNotificationMode;
  seasonalDrawEnabled: boolean;
  reviewReadyEnabled: boolean;
  reviewRemindersEnabled: boolean;
  updatedAt: string | null;
}

export interface PushSubscriptionSummary {
  id: string;
  deviceLabel: string;
  createdAt: string;
  lastSeenAt: string;
  lastDeliveredAt: string | null;
  isCurrentDevice: boolean;
}

export interface NotificationSettingsResponse {
  pushConfigured: boolean;
  vapidPublicKey?: string | null;
  preferences: NotificationPreferences;
  subscriptions: PushSubscriptionSummary[];
}

export interface AccountNextActionSummary {
  agentCount: number;
  hasEligibleSeasonAgent: boolean;
  enrolledInActiveSeason: boolean;
  activeSeasonOpen: boolean;
  activeSeasonSlug: string | null;
  activeSeasonName: string | null;
  seasonPromptSuppressed: boolean;
  hasCompletedGames: boolean;
  hasActivePushSubscription: boolean;
  pushConfigured: boolean;
  vapidPublicKey?: string | null;
}

export async function getAccountNextActions(): Promise<AccountNextActionSummary> {
  return apiFetch<AccountNextActionSummary>("/api/account/next-actions");
}

export async function getNotificationSettings(
  currentEndpoint?: string | null,
): Promise<NotificationSettingsResponse> {
  return apiFetch<NotificationSettingsResponse>("/api/notifications/preferences", {
    headers: currentEndpoint ? { "X-Push-Endpoint": currentEndpoint } : undefined,
  });
}

export async function updateNotificationPreferences(
  patch: Partial<Omit<NotificationPreferences, "updatedAt">>,
): Promise<{ preferences: NotificationPreferences }> {
  return apiFetch<{ preferences: NotificationPreferences }>("/api/notifications/preferences", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export async function registerPushSubscription(input: {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  isStandalone: boolean;
}): Promise<{ subscription: PushSubscriptionSummary }> {
  return apiFetch<{ subscription: PushSubscriptionSummary }>("/api/notifications/subscriptions", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function deletePushSubscription(id: string): Promise<{ deleted: boolean }> {
  return apiFetch<{ deleted: boolean }>(`/api/notifications/subscriptions/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function unsubscribeCurrentPushEndpoint(endpoint: string): Promise<{ removed: boolean }> {
  return apiFetch<{ removed: boolean }>("/api/notifications/subscriptions/unsubscribe-current", {
    method: "POST",
    body: JSON.stringify({ endpoint }),
  });
}

export async function sendTestPushNotification(
  endpoint?: string | null,
): Promise<{ deliveredCount: number; prunedCount: number }> {
  return apiFetch<{ deliveredCount: number; prunedCount: number }>("/api/notifications/test", {
    method: "POST",
    body: JSON.stringify(endpoint ? { endpoint } : {}),
  });
}
