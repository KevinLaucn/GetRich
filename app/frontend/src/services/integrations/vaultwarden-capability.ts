import { createContext, useContext } from 'react';

/** Session-scoped, non-secret capability. Not persisted or polled. */
export const VaultwardenOriginContext = createContext<string | null>(null);
export const useVaultwardenOrigin = () => useContext(VaultwardenOriginContext);
export const VAULTWARDEN_CHANGED = 'getrich:vaultwarden-configuration-changed';

export const VaultwardenOwnerContext = createContext<string>('');
export const useVaultwardenOwner = () => useContext(VaultwardenOwnerContext);
export const VAULTWARDEN_SESSION_CLEAR = 'getrich:vaultwarden-session-clear';
export class VaultwardenChangeEvent extends Event {
  readonly openOrigin?: string;
  constructor(openOrigin?: string){super(VAULTWARDEN_CHANGED);this.openOrigin=openOrigin;}
}

// A per-origin transient marker invalidates sibling tabs without sharing any
// credentials, owner identity, capability or endpoint address.
export const VAULTWARDEN_PEER_KEY='getrich-vaultwarden-peer-invalidate';
export function publishVaultwardenChange(event:VaultwardenChangeEvent){
  window.dispatchEvent(event);
  try {
    localStorage.setItem(VAULTWARDEN_PEER_KEY,crypto.randomUUID());
    localStorage.removeItem(VAULTWARDEN_PEER_KEY);
  } catch { /* local event still applies */ }
}
