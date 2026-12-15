import { useEffect, useState } from 'react';
import { quietHoursActive } from '@/services/notification-preferences';

export interface QuietHoursProfile {
  quietHoursEnabled: boolean;
  quietHoursStart?: string;
  quietHoursEnd?: string;
  timeZone?: string;
}

export function useQuietHours(profile: QuietHoursProfile): boolean {
  const { quietHoursEnabled } = profile;
  const [now, setNow] = useState<Date>(() => new Date());
  useEffect(() => {
    if (!quietHoursEnabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function sync(): void {
      clearTimeout(timer);
      const current = new Date();
      setNow(current);
      timer = setTimeout(sync, 60000 - (current.getTime() % 60000));
    }
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [quietHoursEnabled]);
  return Boolean(quietHoursActive(profile, now));
}
