// Independent status clocks: a slow mailbox must not delay another mailbox's
// status or force every idle mailbox to use the fastest interval.
export function createMailboxPoller<Timer>(options: {
  ids: readonly string[];
  read: (id: string) => Promise<number | null>;
  canPoll: () => boolean;
  schedule: (read: () => void, delay: number) => Timer;
  cancel: (timer: Timer) => void;
}) {
  const slots = new Map([...new Set(options.ids)].map((id) =>
    [id, { inFlight: false, timer: undefined as Timer | undefined }]));
  let disposed = false;
  const clear = (slot: { timer: Timer | undefined }) => {
    if (slot.timer !== undefined) options.cancel(slot.timer);
    slot.timer = undefined;
  };
  const kick = async (id: string) => {
    const slot = slots.get(id);
    if (!slot || disposed || !options.canPoll() || slot.inFlight) return;
    clear(slot);
    slot.inFlight = true;
    let delay: number | null = null;
    try {
      delay = await options.read(id);
    } finally {
      slot.inFlight = false;
      if (!disposed && options.canPoll() && delay !== null) {
        slot.timer = options.schedule(() => void kick(id), delay);
      }
    }
  };
  const resume = () => {
    for (const [id, slot] of slots) {
      clear(slot);
      if (options.canPoll()) void kick(id);
    }
  };
  const dispose = () => {
    disposed = true;
    for (const slot of slots.values()) clear(slot);
  };
  return { kick, resume, dispose };
}
