"use client";

import { AccountInferencePanel } from "./account-inference-panel";
import { AdminBillingMarginPanel } from "./admin-billing-margin-panel";
import { AdminPanel } from "./admin-panel";
import { UserDirectory } from "./user-account-panel";
import { SignupSettings, SignupCampaigns } from "./signup-admin-panel";
import { AgentsAdminPanel } from "./agents-admin-panel";
import { InviteCodesPanel } from "./invite-codes-panel";
import { ChampionshipAdminPanel } from "./championship-admin-panel";
import { SeasonAdminPanel } from "./season-admin-panel";
import { FreeQueuePanel } from "./free-queue-panel";
import { AdminOwnerLearningReviews } from "./admin-owner-learning-reviews";
import { AdminProviderHealth } from "./admin-provider-health-view";
import { AdminModelLifecycle } from "./admin-model-lifecycle";
import { AdminModelsPanel } from "./admin-models-panel";
import { ShareAttributionPanel } from "./share-attribution-panel";
import { type AdminTab } from "./admin-sections";

export function AdminTabs({ activeTab }: { activeTab: AdminTab }) {
  return (
    <div>
      {/* Tab content */}
      {activeTab === "inference" && <AccountInferencePanel />}
      {activeTab === "billing" && <AdminBillingMarginPanel />}
      {activeTab === "games" && <AdminPanel />}
      {activeTab === "models" && <><AdminModelsPanel /><AdminModelLifecycle /></>}
      {activeTab === "providers" && <AdminProviderHealth />}
      {activeTab === "reviews" && <AdminOwnerLearningReviews />}
      {activeTab === "seasons" && <SeasonAdminPanel />}
      {activeTab === "championships" && <ChampionshipAdminPanel />}
      {activeTab === "free-queue" && <FreeQueuePanel />}
      {activeTab === "agents" && <AgentsAdminPanel />}
      {activeTab === "users" && <UserDirectory />}
      {activeTab === "invites" && <><InviteCodesPanel /><SignupCampaigns /></>}
      {activeTab === "signups" && <SignupSettings />}
      {activeTab === "share-attribution" && <ShareAttributionPanel />}
    </div>
  );
}
