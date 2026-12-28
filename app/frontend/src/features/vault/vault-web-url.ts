import { normalizedVaultWebsiteHost } from './vault-platform-brand.ts';

/** Only a normalized HTTPS service root or the supported /vault prefix.
 * The origin was already verified by the server capability; do not infer an
 * endpoint from user input or include any credential, query or fragment. */
export function officialVaultWebUrl(origin:string):string|null {
  if(/[\s@%]/.test(origin)||!/^https:\/\/[^/?#\\]+(?:\/vault\/?)?\/?$/.test(origin))return null;
  try {
    const url=new URL(origin);
    if(url.protocol!=='https:'||url.username||url.password||url.port||url.search||url.hash||!['/','/vault','/vault/'].includes(url.pathname))return null;
    url.pathname=url.pathname.replace(/\/$/,'')+'/';
    return url.href;
  } catch {return null;}
}

/** A user-initiated login website, never a regex or authenticator URI. */
export function vaultLoginWebsite(uris:ReadonlyArray<{uri?:string;match?:number}>):string|null {
  for(const entry of uris){
    const value=entry.uri;
    if(!value||entry.match===4||entry.match===5||/[\u0000-\u0020\\]/.test(value))continue;
    const candidate=/^https?:\/\//i.test(value)?value:/^[a-z0-9.-]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(value)?'https://'+value:'';
    if(!candidate)continue;
    try{const url=new URL(candidate);if(['http:','https:'].includes(url.protocol)&&!url.username&&!url.password&&url.hostname&&!/^https?:\/\/@/i.test(candidate))return url.href;}catch{/* malformed */}
  }
  return null;
}

/** Only a literal normalized domain under the configured Vaultwarden mount.
 * Never allow item-controlled paths, credentials or query parameters here. */
export function vaultSiteIconUrl(origin: string, host: string): URL | null {
  const base = officialVaultWebUrl(origin);
  if (!base || normalizedVaultWebsiteHost(host) !== host) return null;
  return new URL(`icons/${host}/icon.png`, base);
}
