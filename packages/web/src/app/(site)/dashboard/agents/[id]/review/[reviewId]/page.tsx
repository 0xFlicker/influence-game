import { AuthGate } from "@/components/auth-gate";
import { Nav } from "@/components/nav";
import { OwnerLearningReviewWorkspace } from "@/app/dashboard/agents/[id]/review/owner-learning-workspace";

export const metadata = {
  title: "Coaching Review — The House",
};

export default async function OwnerLearningReviewPage({
  params,
}: {
  params: Promise<{ id: string; reviewId: string }>;
}) {
  const { id, reviewId } = await params;
  return (
    <div className="olm-page min-h-screen">
      <Nav />
      <main className="olm-shell">
        <AuthGate preset="review"><OwnerLearningReviewWorkspace agentId={id} reviewId={reviewId} /></AuthGate>
      </main>
    </div>
  );
}
