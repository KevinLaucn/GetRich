import { Modal } from '@/components/common/Modal';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';

export function ActionConfirmation({
  action,
  name,
  effects,
  busy,
  close,
  confirm,
}: {
  action: '发布' | '启用' | '重试';
  name: string;
  effects: string;
  busy: boolean;
  close: () => void;
  confirm: () => void;
}) {
  return (
    <Modal
      title={'确认' + action + '？'}
      close={close}
      dismissDisabled={busy}
      footer={
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>
            取消
          </Button>
          <Button disabled={busy} onClick={confirm}>
            {busy && <Spinner />}确认{action}
          </Button>
        </DialogFooter>
      }
    >
      <div className="space-y-2">
        <p className="wrap-anywhere">
          「{name}」
          {action === '重试'
            ? '会从失败步骤继续执行。'
            : action === '启用'
              ? '将按已发布版本运行，草稿不会生效。'
              : '将在触发时运行。'}
        </p>
        <p className="text-destructive">运行时可能实际执行「{effects}」。请先核对目标和内容。</p>
      </div>
    </Modal>
  );
}
