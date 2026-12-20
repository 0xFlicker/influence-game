const isCapabilityMediaPath=(pathname:string)=>
  pathname.startsWith("/api/admin/production/")
  || /^\/api\/agent-profiles\/images\/[a-f0-9]{64}$/.test(pathname)
  || /^\/api\/puzzler\/[^/]+\/assets\//.test(pathname);

export const WORKER_MEDIA_URL_CHUNK_SIZE = 200;

export interface WorkerMediaDownload {
  url?: string;
  contentType?: string;
  sha256?: string;
  durationMs?: number;
}

export type WorkerMediaFetch = typeof fetch & {
  prefetchUrls?: (urls: Iterable<string>) => Promise<void>;
};

/** Private production and character-asset reads use the job capability (or short-lived direct S3 presign); public/local-upload media stays unauthenticated. */
export function workerMediaFetch(
  api:URL,
  jobId:string,
  token:string,
  signal:AbortSignal,
  proxy?:string,
  fetcher:typeof fetch=fetch,
  mediaDownloads?:Readonly<Record<string,WorkerMediaDownload>>,
):WorkerMediaFetch {
  const downloads = new Map<string, WorkerMediaDownload>(Object.entries(mediaDownloads ?? {}));
  const resolvedPaths = new Set<string>(downloads.keys());

  const prefetchUrls = async (urls: Iterable<string>): Promise<void> => {
    const pending: string[] = [];
    const seen = new Set<string>();
    for (const raw of urls) {
      if (!raw || typeof raw !== "string") continue;
      let parsed: URL;
      try {
        parsed = new URL(raw, api);
      } catch {
        continue;
      }
      if (parsed.origin !== api.origin || !isCapabilityMediaPath(parsed.pathname)) continue;
      const pathKey = parsed.pathname + parsed.search;
      if (resolvedPaths.has(pathKey) || seen.has(pathKey)) continue;
      seen.add(pathKey);
      pending.push(pathKey);
    }
    if (pending.length === 0) return;

    for (let offset = 0; offset < pending.length; offset += WORKER_MEDIA_URL_CHUNK_SIZE) {
      signal.throwIfAborted();
      const chunk = pending.slice(offset, offset + WORKER_MEDIA_URL_CHUNK_SIZE);
      for (const pathKey of chunk) resolvedPaths.add(pathKey);
      try {
        const response = await fetcher(new URL(`/api/internal/renders/${jobId}/media-urls`, api), {
          method: "POST",
          redirect: "error",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ paths: chunk }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          ...(proxy ? { proxy } : {}),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          continue;
        }
        const payload = (await response.json()) as { downloads?: Record<string, WorkerMediaDownload> };
        if (payload?.downloads && typeof payload.downloads === "object") {
          for (const [pathKey, entry] of Object.entries(payload.downloads)) {
            downloads.set(pathKey, entry);
          }
        }
      } catch (error) {
        if (signal.aborted) throw error;
        // Fall back to GET /api/internal/renders/:id/media on transient batch-resolve failures.
      }
    }
  };

  return Object.assign(async(resource:Parameters<typeof fetch>[0],init?:RequestInit)=> {
    const url=new URL(String(resource));
    const effectiveSignal = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
    if(url.origin===api.origin&&isCapabilityMediaPath(url.pathname)) {
      const pathKey=url.pathname+url.search;
      const direct=downloads.get(pathKey);
      if(direct?.url) {
        const directResponse=await fetcher(direct.url,{
          redirect:"error",
          signal:effectiveSignal,
          ...(proxy?{proxy}:{}),
        });
        if(directResponse.ok&&/^(image|audio|video)\//.test(directResponse.headers.get("content-type")??"")) {
          return directResponse;
        }
        await directResponse.body?.cancel().catch(()=>{});
      }
      return fetcher(new URL(`/api/internal/renders/${jobId}/media?path=${encodeURIComponent(pathKey)}`,api),{
        ...init,headers:{Authorization:`Bearer ${token}`},signal:effectiveSignal,...(proxy?{proxy}:{})});
    }
    return fetcher(resource,{...init,signal:effectiveSignal,...(proxy?{proxy}:{})});
  },{preconnect:fetcher.preconnect,prefetchUrls});
}
