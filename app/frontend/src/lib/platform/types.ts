export type SyncMode = 'smart' | 'full_offline' | 'on_demand';
export type SyncHistoryRange = 'days30' | 'days90' | 'days180' | 'all';
export type SyncPhase =
  | 'idle'
  | 'initial_bootstrap'
  | 'background_syncing'
  | 'paused'
  | 'completed'
  | 'error';

export type UpdateChannel = 'stable' | 'beta';
export type UpdateState =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready_to_install'
  | 'installing'
  | 'restarting'
  | 'completed'
  | 'failed';

export interface ServerHistoryEntry {
  origin: string;
  label: string;
  lastConnectedAt: string;
  serverVersion?: string | null;
}

export interface AccountHistoryEntry {
  serverOrigin: string;
  email: string;
  scope: string;
  autoLogin: boolean;
  lastLoginAt: string;
}

export interface DesktopSettings {
  launchAtStartup: boolean;
  minimizeToTrayOnClose: boolean;
  restoreWindowOnStartup: boolean;
  defaultLandingRoute: string;
  syncMode: SyncMode;
  syncHistoryRange: SyncHistoryRange;
  autoDownloadAttachments: boolean;
  attachmentCacheLimitMb: number;
  updateChannel: UpdateChannel | string;
  autoCheckUpdates: boolean;
  autoDownloadUpdates: boolean;
  installUpdatesOnQuit: boolean;
  ignoredUpdateVersion?: string | null;
}

export interface UpdateInfo {
  version: string;
  releaseNotes: string;
  publishedAt?: string | null;
  channel: UpdateChannel;
}

export interface UpdateStatusSnapshot {
  state: UpdateState;
  channel: UpdateChannel;
  currentVersion: string;
  available?: UpdateInfo | null;
  downloadedBytes: number;
  totalBytes?: number | null;
  lastCheckedAt?: string | null;
  error?: string | null;
}

export interface SyncStatusSnapshot {
  phase: SyncPhase;
  mode: SyncMode;
  historyRange: SyncHistoryRange;
  syncedItems: number;
  syncedThreads: number;
  syncedBodies: number;
  totalItems?: number | null;
  coverageFrom?: string | null;
  coverageTo?: string | null;
  lastSyncedAt?: string | null;
  lastError?: string | null;
  activeAccountId?: string | null;
}

export interface DesktopBootstrapState {
  clientVersion: string;
  installRoot: string;
  dataRoot: string;
  dataDir: string;
  defaultServer?: string | null;
  activeServer?: string | null;
  activeAccount?: [string, string] | null;
  servers: ServerHistoryEntry[];
  accounts: AccountHistoryEntry[];
  settings: DesktopSettings;
  updateStatus: UpdateStatusSnapshot;
  syncStatus: SyncStatusSnapshot;
}

export interface ServerCapabilities {
  serverVersion: string;
  apiVersion: string;
  minDesktopVersion: string;
  recommendedDesktopVersion: string;
  accountApiEnabled: boolean;
  mailEnabled: boolean;
  capabilities: string[];
}

export interface CapabilityCheckResult {
  compatible: boolean;
  updateRequired: boolean;
  updateRecommended: boolean;
  serverOrigin: string;
  capabilities: ServerCapabilities;
}

export interface StorageStats {
  installRoot: string;
  dataRoot: string;
  dataDir: string;
  databasePath: string;
  databaseBytes: number;
  /** Managed attachment cache across all accounts in the data root. */
  attachmentsBytes: number;
  /** Long-term files count toward the attachment quota but are never evicted. */
  savedAttachmentsBytes: number;
  /** Size of data/, excluding temporary attachments and long-term files. */
  totalCacheBytes: number;
  freeDiskBytes?: number | null;
}

export interface DesktopAboutInfo {
  version: string;
  os: string;
  arch: string;
  schemaVersion: number;
  apiVersion: string;
  repositoryUrl: string;
}

export interface LocalSearchHit {
  itemId: string;
  kind: string;
  accountId: string;
  title: string;
  snippet: string;
}

export interface DesktopHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  bodyBase64?: string;
}
