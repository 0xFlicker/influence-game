export function puzzlerSourcePath(gameId: string, audience: string, revision?: string) {
  const query = new URLSearchParams({ audience });
  if (revision) query.set("revision", revision);
  return `/api/puzzler/${encodeURIComponent(gameId)}/source?${query}`;
}

export type PreviewAudience = "combined" | "public";
export interface EditorSelection {
  moment?: string;
  revision?: string;
  audience?: PreviewAudience;
}

export function presentationEditorPath(gameId: string, {moment, revision, audience}: EditorSelection = {}) {
  const query = new URLSearchParams();
  if (moment) query.set("moment", moment);
  if (revision) query.set("revision", revision);
  if (audience) query.set("audience", audience);
  return `/admin/puzzler/editor/${encodeURIComponent(gameId)}${query.size ? "?" + query : ""}`;
}

export function presentationStudioPath(slug: string, {
  version,
  match,
  moment,
  revision,
  audience,
}: EditorSelection & { version?: string; match?: string } = {}) {
  const query = new URLSearchParams();
  if (version) query.set("version", version);
  if (match) query.set("match", match);
  if (moment) query.set("moment", moment);
  if (revision) query.set("revision", revision);
  if (audience) query.set("audience", audience);
  return `/admin/puzzler/games/${encodeURIComponent(slug)}/presentation${query.size ? "?" + query : ""}`;
}

/** Each match pins one House renderer across Watch, Studio and export. */
export function puzzlerRendererPath(gameId: string) {
  return `/api/puzzler/${encodeURIComponent(gameId)}/renderer`;
}
