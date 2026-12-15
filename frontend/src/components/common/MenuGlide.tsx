import type { ReactNode } from 'react';
import { ListGlide } from '@/components/common/ListGlide';
import { useListGlide } from '@/hooks/useListGlide';

export interface MenuGlideProps {
  children: ReactNode;
}

export function MenuGlide({ children }: MenuGlideProps) {
  const { bindings, hover } = useListGlide(undefined);
  return (
    <div
      className="glide-list glide-navigation glide-menu"
      {...bindings}
      onKeyDown={(event) => {
        if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
          bindings.onPointerLeave();
        }
      }}
    >
      <ListGlide hover={hover} />
      {children}
    </div>
  );
}
