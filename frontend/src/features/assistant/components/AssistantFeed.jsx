import { Pill } from '@/components/common/Pill';
import { Button } from '@/components/ui/button';

export function AssistantFeed({ alerts, onDismiss, onOpen }) {
  if (!alerts.length)
    return (
      <div className="m-auto flex flex-col items-center gap-2 px-4 text-center">
        <p className="text-sm font-medium">暂时没有待处理建议</p>
        <p className="text-xs text-(--shell-ink-soft)">本次会话已暂缓的事项不会修改业务记录。</p>
      </div>
    );
  return (
    <ul aria-label="助手建议" className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
      {alerts.map((alert) => (
        <li
          key={alert.id}
          className="flex flex-col gap-2.5 rounded-(--radius-assistant-message) bg-(--shell-tint) p-3 text-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <Pill>{alert.status}</Pill>
            <span className="text-(--shell-ink-soft)">本地样例</span>
          </div>
          <h3 className="font-medium">{alert.name}</h3>
          <p className="text-(--shell-ink-soft)">{alert.note}</p>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => onDismiss(alert.id)}>
              稍后处理
            </Button>
            <Button size="sm" onClick={() => onOpen(alert)}>
              查看记录
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );
}
