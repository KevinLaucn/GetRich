import { useRef } from 'react';
import { Paperclip, Type } from 'lucide-react';
import { ActionTooltip } from './ActionTooltip';
import { WorkspaceAction } from './WorkspaceAction';
import { WorkspaceFileInput } from './WorkspaceField';

export interface ComposerToolsProps {
  onFiles: (files: File[]) => void;
  formatting?: boolean;
  formatId?: string;
  onFormatting?: () => void;
  busy?: boolean;
  accept?: string;
  multiple?: boolean;
  attachmentLabel?: string;
  pickerLabel?: string;
  formattingLabel?: string;
}

export function ComposerTools({
  onFiles,
  formatting,
  formatId,
  onFormatting,
  busy,
  accept,
  multiple = true,
  attachmentLabel = '添加附件',
  pickerLabel = '选择附件',
  formattingLabel = '文本格式',
}: ComposerToolsProps) {
  const picker = useRef<HTMLInputElement | null>(null);
  return (
    <>
      <WorkspaceFileInput
        ref={picker}
        onFiles={onFiles}
        accept={accept}
        multiple={multiple}
        disabled={busy}
        aria-label={pickerLabel}
      />
      <ActionTooltip
        label="添加附件"
        disabled={busy}
        trigger={
          <WorkspaceAction
            type="button"
            className="mx-detail-action mx-thread-action"
            disabled={busy}
            aria-label={attachmentLabel}
            onClick={() => picker.current?.click()}
          >
            <Paperclip className="size-4" aria-hidden="true" />
          </WorkspaceAction>
        }
      />
      {onFormatting && <ActionTooltip
        label="文本格式"
        trigger={
          <WorkspaceAction
            type="button"
            className="mx-detail-action mx-thread-action mx-format-action"
            aria-controls={formatting ? formatId : undefined}
            aria-expanded={formatting}
            aria-label={formattingLabel}
            onMouseDown={(event) => event.preventDefault()}
            onClick={onFormatting}
          >
            <Type className="size-4" aria-hidden="true" />
          </WorkspaceAction>
        }
      />}
    </>
  );
}
