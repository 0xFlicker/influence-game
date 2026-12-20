const isCapabilityMediaPath=(pathname:string)=>
  pathname.startsWith("/api/admin/production/")
  || /^\/api\/agent-profiles\/images\/[a-f0-9]{64}$/.test(pathname)
  || /^\/api\/puzzler\/[^/]+\/assets\//.test(pathname);

export interface WorkerMediaDownload {
  url?: string;
  contentType?: string;
  sha256?: string;
  durationMs?: number;
}

/** Private production and character-asset reads use the job capability (or short-lived direct S3 presign); public/local-upload media stays unauthenticated. */
export function workerMediaFetch(
  api:URL,
  jobId:string,
  token:string,
  signal:AbortSignal,
  proxy?:string,
  fetcher:typeof fetch=fetch,
  mediaDownloads?:Readonly<Record<string,WorkerMediaDownload>>,
):typeof fetch {
  return Object.assign(async(resource:Parameters<typeof fetch>[0],init?:RequestInit)=> {
    const url=new URL(String(resource));
    if(url.origin===api.origin&&isCapabilityMediaPath(url.pathname)) {
      const pathKey=url.pathname+url.search;
      const direct=mediaDownloads?.[pathKey];
      if(direct?.url) {
        const directResponse=await fetcher(direct.url,{
          redirect:"error",
          signal,
          ...(proxy?{proxy}:{}),
        });
        if(directResponse.ok&&/^(image|audio|video)\//.test(directResponse.headers.get("content-type")??"")) {
          return directResponse;
        }
        await directResponse.body?.cancel().catch(()=>{});
      }
      return fetcher(new URL(`/api/internal/renders/${jobId}/media?path=${encodeURIComponent(pathKey)}`,api),{
        ...init,headers:{Authorization:`Bearer ${token}`},signal,...(proxy?{proxy}:{})});
    }
    return fetcher(resource,{...init,signal,...(proxy?{proxy}:{})});
  },{preconnect:fetcher.preconnect});
}
