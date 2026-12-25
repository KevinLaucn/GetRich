// Module-local integration state is created only when its feature is loaded.
// Authentication can invalidate already-loaded runtimes synchronously without
// pulling those features into the sign-in bundle or waiting on a dynamic import.
type Runtime = 'mailDirectory' | 'integrationStatuses';
type ResetOptions = { clearPersisted: boolean };
type RuntimeReset = (options: ResetOptions) => void;
const resets = new Map<Runtime, RuntimeReset>();

export function registerSessionRuntimeReset(runtime: Runtime, reset: RuntimeReset): void {
  resets.set(runtime, reset);
}

export function resetSessionRuntimes({ clearPersisted = true }: Partial<ResetOptions> = {}): void {
  // Preserve deterministic invalidation order; observers of the integration
  // store must not get an old mailbox directory from its in-flight slot.
  for (const runtime of ['mailDirectory', 'integrationStatuses'] as const) {
    resets.get(runtime)?.({ clearPersisted });
  }
}
