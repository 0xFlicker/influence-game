import { Nav } from "@/components/nav";
import { AuthGate } from "@/components/auth-gate";
import { Recovery } from "@/app/moderation/recovery/recovery";
export default function RecoveryPage() { return <div className="influence-page flex min-h-screen flex-col"><Nav /><main className="flex-1"><AuthGate preset="moderation"><Recovery /></AuthGate></main></div>; }
