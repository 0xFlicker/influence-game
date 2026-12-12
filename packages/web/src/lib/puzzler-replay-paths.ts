export function puzzlerSourcePath(gameId: string, audience: string) {
  return `/api/puzzler/${encodeURIComponent(gameId)}/source?${new URLSearchParams({ audience })}`;
}

/** Each match pins one House renderer across Watch, Studio and export. */
export function puzzlerRendererPath(gameId: string) {
  return `/api/puzzler/${encodeURIComponent(gameId)}/renderer`;
}
