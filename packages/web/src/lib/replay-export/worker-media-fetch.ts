const isCapabilityMediaPath=(pathname:string)=>pathname.startsWith("/api/admin/production/")||/^\/api\/agent-profiles\/images\/[a-f0-9]{64}$/.test(pathname);

/** Private production and character-asset reads use the job capability; public/local-upload media stays unauthenticated. */
export function workerMediaFetch(api:URL,jobId:string,token:string,signal:AbortSignal,proxy?:string,fetcher:typeof fetch=fetch):typeof fetch {
  return Object.assign(async(resource:Parameters<typeof fetch>[0],init?:RequestInit)=> {
    const url=new URL(String(resource));
    if(url.origin===api.origin&&isCapabilityMediaPath(url.pathname))return fetcher(new URL(`/api/internal/renders/${jobId}/media?path=${encodeURIComponent(url.pathname+url.search)}`,api),{
      ...init,headers:{Authorization:`Bearer ${token}`},signal,...(proxy?{proxy}:{})});
    return fetcher(resource,{...init,signal,...(proxy?{proxy}:{})});
  },{preconnect:fetcher.preconnect});
}
