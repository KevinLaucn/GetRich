import { useEffect, useState } from 'react';
import { quietHoursActive } from '@/services/notification-preferences';

export function useQuietHours(profile) {
  const { quietHoursEnabled } = profile;
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!quietHoursEnabled) return;
    let timer;
    function sync() {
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
  return quietHoursActive(profile, now);
}
