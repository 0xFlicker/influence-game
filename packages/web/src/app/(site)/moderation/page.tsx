import { Nav } from "@/components/nav";
import { PermissionPageGate } from "@/components/permission-page-gate";
import { ModerationInbox } from "@/app/moderation/moderation-inbox";

export const metadata = { title: "Moderation — The House" };

export default function ModerationPage() {
  return (
    <div className="influence-page flex min-h-screen flex-col">
      <Nav />
      <main className="flex-1">
        <PermissionPageGate
          permission="review_agent_content"
          accessPreset="moderation"
          deniedEyebrow="The House · Moderation"
          deniedTitle="Moderator access required."
          deniedMessage="Character review queues are restricted to authorized House moderators. Switch to a moderator account below or return to The House."
          deniedLinks={[
            { href: "/dashboard", label: "Go to dashboard" },
            { href: "/", label: "Return to The House" },
          ]}
        >
          <ModerationInbox />
        </PermissionPageGate>
      </main>
    </div>
  );
}
