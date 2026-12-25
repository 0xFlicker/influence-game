import { Suspense } from "react";
import { Nav } from "@/components/nav";
import { AuthGate } from "@/components/auth-gate";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";
import { BillingContent } from "@/app/dashboard/billing/billing-content";

export const metadata = {
  title: "House Credits & Billing — The House",
};

export default function BillingPage() {
  return (
    <div className="influence-page min-h-screen flex flex-col">
      <Nav />
      <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:py-10">
        <AuthGate>
          <Suspense
            fallback={
              <HouseColdStartState
                eyebrow="House Credits"
                title="Opening your billing wallet…"
                detail="Loading your credits, subscription status, and catalog."
                wakingDetail="The House rests between visits. Waking your wallet — usually ready in about 15 seconds."
              />
            }
          >
            <BillingContent />
          </Suspense>
        </AuthGate>
      </main>
    </div>
  );
}
