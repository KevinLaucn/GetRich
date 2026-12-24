import { useCallback, useRef, useState } from 'react';
import { notify } from '@/components/common/notifications';
import type { InfiniteData } from '@tanstack/react-query';
import { desktopPlatform, isDesktopRuntime } from '@/lib/platform';
import {
  appQueryClient,
  broadcastQueryInvalidation,
  getActiveCacheScopeKey,
  getCacheSessionGeneration,
  queryKeys,
  removePersistentIdbEntries,
} from '@/lib/query-client';
import type { BaseThread, MailThread } from '@/services/http-client';
import { updateMailStar } from '@/services/integrations/mail';
import { projectMailStarRows, type MailStarChange } from './mail-star-projection';

type StarEntry = MailStarChange & {
  account: string;
  generation: number;
};

type MailListSnapshot = InfiniteData<{ threads: MailThread[] }>;

function key(entry: Pick<StarEntry, 'account' | 'generation' | 'thread'>) {
  return JSON.stringify([entry.generation, entry.account, entry.thread.id]);
}

function patchConfirmedStar(entry: StarEntry) {
  const lists = queryKeys.mail.lists(entry.account);
  const changes = new Map([[entry.thread.id, entry]]);
  for (const [queryKey] of appQueryClient.getQueriesData<MailListSnapshot>({ queryKey: lists })) {
    const favorites = queryKey[3] === 'starred';
    appQueryClient.setQueryData<MailListSnapshot>(queryKey, (current) => {
      if (!current?.pages.length) return current;
      const included = current.pages.some((page) =>
        page.threads.some((thread) => thread.id === entry.thread.id),
      );
      if (!included && (!favorites || !entry.starred || !entry.row)) return current;
      const pages = current.pages.map((page, index) => {
        const threads = projectMailStarRows(
          page.threads,
          favorites,
          changes,
          index === 0 && !included,
        );
        return threads === page.threads ? page : { ...page, threads };
      });
      return pages.some((page, index) => page !== current.pages[index])
        ? { ...current, pages }
        : current;
    });
  }
  void removePersistentIdbEntries(`mailLists:${getActiveCacheScopeKey()}:${entry.account}:`);
}

export function useOptimisticMailStar() {
  const inFlight = useRef(new Map<string, StarEntry>());
  const [entries, setEntries] = useState<StarEntry[]>([]);
  const setStar = useCallback(
    async (account: string, thread: BaseThread, starred: boolean, row?: MailThread) => {
      const generation = getCacheSessionGeneration();
      const entry = { account, thread, row, starred, generation };
      const id = key(entry);
      if (inFlight.current.has(id)) return false;
      if (thread.starred === starred) return true;
      inFlight.current.set(id, entry);
      setEntries([...inFlight.current.values()]);
      const queryKey = queryKeys.mail.lists(account);
      try {
        const result = await updateMailStar(account, thread.id, starred);
        if (getCacheSessionGeneration() !== generation) return false;
        await appQueryClient.cancelQueries({ queryKey });
        if (getCacheSessionGeneration() !== generation) return false;
        patchConfirmedStar({ ...entry, starred: result.starred });
        void appQueryClient.invalidateQueries({ queryKey, type: 'inactive', refetchType: 'none' });
      if (isDesktopRuntime()) void desktopPlatform.triggerMailSync(account).catch(() => {});
      broadcastQueryInvalidation(queryKey);
        return result.starred === starred;
      } catch (error) {
        // A merged request can record partial successes upstream. Re-read rather
        // than sticking to the pre-request state after the temporary overlay drops.
        if (getCacheSessionGeneration() !== generation) return false;
        const code = (error as { code?: string } | null)?.code;
        if (code === 'mail_mutation_pending') {
          patchConfirmedStar(entry);
          void appQueryClient.invalidateQueries({ queryKey, refetchType: 'none' });
          broadcastQueryInvalidation(queryKey);
          notify.warning({ title: '收藏操作已受理，等待同步' });
          return true;
        }
        void appQueryClient.invalidateQueries({ queryKey, refetchType: 'active' });
        if (code === 'mail_mutation_partial') {
          notify.warning({ title: '部分收藏操作尚未完成，正在同步实际状态' });
          return false;
        }
        throw error;
      } finally {
        inFlight.current.delete(id);
        setEntries([...inFlight.current.values()]);
      }
    },
    [],
  );
  return { entries, setStar };
}

export type OptimisticMailStarEntry = StarEntry;
