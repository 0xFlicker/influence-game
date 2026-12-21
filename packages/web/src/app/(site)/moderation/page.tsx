import { Nav } from "@/components/nav";
import { AuthGate } from "@/components/auth-gate";
import { ModerationInbox } from "@/app/moderation/moderation-inbox";
export const metadata = { title: "Moderation — The House" };
export default function ModerationPage() { return <div className="influence-page flex min-h-screen flex-col"><Nav /><main className="flex-1"><AuthGate preset="moderation"><ModerationInbox /></AuthGate></main></div>; }
