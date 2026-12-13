import { DialogContent } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

const widths = {
  wide: 'sm:max-w-[min(var(--container-3xl),calc(100%_-_2rem))]',
};

export function WorkspaceDialogContent({ width = 'default', className, ...props }) {
  return <DialogContent className={cn(widths[width], className)} {...props} />;
}
