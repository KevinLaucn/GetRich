import { useEffect, useRef } from 'react';
import { replaceEqualDeep } from '@tanstack/react-query';
import type { MailContactSelection } from './live-mail-workspace-shared';

// The visible list or reader owns the selection. Rebuilt row projections should
// not trigger another shell render when the participant data is unchanged.
export function useMailContact(
  publish: ((contact: MailContactSelection | null) => void) | undefined,
  thread: Pick<MailContactSelection, 'id' | 'name' | 'live'> | null,
  externalContacts: NonNullable<MailContactSelection['externalContacts']>,
) {
  const published = useRef<MailContactSelection | null>(null);
  useEffect(
    () => () => {
      published.current = null;
      publish?.(null);
    },
    [publish],
  );
  useEffect(() => {
    if (!publish) return;
    const person = externalContacts[0];
    const next = replaceEqualDeep<MailContactSelection | null>(
      published.current,
      thread && person
        ? {
            ...thread,
            from: person.name,
            email: person.email,
            avatarUrl: person.avatarUrl,
            externalContacts,
          }
        : null,
    );
    if (published.current === next) return;
    published.current = next;
    publish(next);
  }, [publish, thread, externalContacts]);
}
