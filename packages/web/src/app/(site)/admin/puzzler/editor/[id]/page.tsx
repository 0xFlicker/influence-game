import { PresentationEditor } from "@/components/games/puzzler/presentation-editor";

export default async function Page({params}: {params: Promise<{id: string}>}) {
  const {id} = await params;
  return <PresentationEditor key={id} gameId={id} />;
}
