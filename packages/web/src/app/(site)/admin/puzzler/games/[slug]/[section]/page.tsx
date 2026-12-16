import { notFound } from "next/navigation";

export default async function Page({ params }: { params: Promise<{ section: string }> }) {
  const { section } = await params;
  if (!["matches", "play", "builds"].includes(section)) {
    notFound();
  }
  return null;
}
