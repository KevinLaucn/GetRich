import { ListGlide } from '@/components/common/ListGlide';
import { useListGlide } from '@/hooks/useListGlide';

export function MenuGlide({ children }) {
  const { bindings, hover } = useListGlide();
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
