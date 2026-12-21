import { Nav } from "@/components/nav";
import { PermissionPageGate } from "@/components/permission-page-gate";
import { Recovery } from "@/app/moderation/recovery/recovery";

export const metadata = { title: "Moderation Recovery — The House" };

export default function RecoveryPage() {
  return (
    <div className="influence-page flex min-h-screen flex-col">
      <Nav />
      <main className="flex-1">
        <PermissionPageGate
          permission="undo_moderation"
          requiredPermissions={["review_agent_content", "undo_moderation"]}
          requiredRoles={["admin", "sysop"]}
          accessPreset="moderation"
          deniedEyebrow="The House · Moderation recovery"
          deniedTitle="Admin recovery access required."
          deniedMessage="Moderation recovery tools are restricted to administrators with undo permission. Switch to an authorized account below or return to the moderation inbox."
          deniedLinks={[
            { href: "/moderation", label: "Moderation inbox" },
            { href: "/", label: "Return to The House" },
          ]}
        >
          <Recovery />
        </PermissionPageGate>
      </main>
    </div>
  );
}
