import { getActiveDesktopServer, isDesktopRuntime } from '@/lib/platform';


/** Production web uses a same-origin worker CSP. Desktop uses its scoped
 * native transport only for the configured server's exact /vault prefix. */
export function nativeVaultAvailable(origin:string):boolean {
  if(typeof __GETRICH_VAULT_PROTOTYPE__==='undefined'||!__GETRICH_VAULT_PROTOTYPE__)return false;
  try {
    const url=new URL(origin.trim());
    if(url.protocol!=='https:'||url.username||url.password||url.hash||url.search)return false;
    if(isDesktopRuntime())return url.origin===getActiveDesktopServer()&&['/vault','/vault/'].includes(url.pathname);
    return typeof __GETRICH_PRODUCTION_BUILD__==='undefined'||!__GETRICH_PRODUCTION_BUILD__||url.origin===location.origin;
  }catch{return false;}
}
