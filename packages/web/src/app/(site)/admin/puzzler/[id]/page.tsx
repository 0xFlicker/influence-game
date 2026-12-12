import { PuzzlerStudio } from "@/components/games/puzzler/puzzler-admin";
export default async function Page({ params }: { params: Promise<{ id: string }> }) { const { id } = await params; return <PuzzlerStudio key={id} gameId={id} />; }
