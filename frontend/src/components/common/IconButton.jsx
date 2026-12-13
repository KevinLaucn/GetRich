import { Button } from '@/components/ui/button';

export function IconButton({ icon: Icon, label, onClick, cls = '', ...props }) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      className={cls}
      title={label}
      aria-label={label}
      onClick={onClick}
      {...props}
    >
      <Icon />
    </Button>
  );
}
