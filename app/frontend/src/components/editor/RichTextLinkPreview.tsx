import { useEffect, useState, type ComponentPropsWithoutRef, type ComponentType, type ReactNode } from 'react';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { registerAutoLink } from '@lexical/link';
import { Link2 } from 'lucide-react';
import { Popover, PopoverContent } from '@/components/ui/popover';
import { safeRichLink } from './safe-rich-html';
import { findRichAutoLink } from './rich-text-auto-link';

const TypedPopover = Popover as ComponentType<{
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
}>;
const TypedPopoverContent = PopoverContent as ComponentType<
  ComponentPropsWithoutRef<'div'> & {
    anchor?: Element | null;
    align?: 'start' | 'center' | 'end';
    initialFocus?: boolean;
    finalFocus?: boolean;
  }
>;

interface LinkPreviewState {
  anchor: Element;
  url: string;
  label: string;
}

const linkConfig = {
  matchers: [findRichAutoLink],
  excludeParents: [],
  changeHandlers: [],
  separatorRegex: /[.,;!?()<>\[\]，。！？；、：（）【】《》“”‘’\s]/u,
};

export function RichTextLinkPreview() {
  const [editor] = useLexicalComposerContext();
  const [preview, setPreview] = useState<LinkPreviewState | null>(null);
  useEffect(() => registerAutoLink(editor, linkConfig), [editor]);
  useEffect(() => {
    function findLink(root: HTMLElement, target: EventTarget | null): LinkPreviewState | null {
      const anchor = target instanceof Element ? target.closest('a[href]') : null;
      const url =
        anchor && root.contains(anchor) ? safeRichLink(anchor.getAttribute('href') ?? '') : null;
      return url && anchor ? { anchor, url, label: anchor.textContent?.trim() || url } : null;
    }
    function handlePointer(event: Event) {
      if (event.currentTarget instanceof HTMLElement) {
        setPreview(findLink(event.currentTarget, event.target));
      }
    }
    function handleExit(event: Event) {
      if (event.currentTarget instanceof HTMLElement && event instanceof PointerEvent) {
        setPreview(findLink(event.currentTarget, event.relatedTarget));
      }
    }
    function handleClick(event: Event) {
      if (!(event.currentTarget instanceof HTMLElement)) return;
      const link = findLink(event.currentTarget, event.target);
      if (!link) return;
      event.preventDefault();
      setPreview(link);
    }
    function clear() {
      setPreview(null);
    }
    const listeners: Array<[string, EventListener]> = [
      ['pointerover', handlePointer],
      ['pointerout', handleExit],
      ['click', handleClick],
      ['keydown', clear],
      ['focusout', clear],
    ];
    return editor.registerRootListener((root, previous) => {
      for (const [type, listener] of listeners) {
        previous?.removeEventListener(type, listener);
        root?.addEventListener(type, listener);
      }
    });
  }, [editor]);

  return (
    <TypedPopover
      open={Boolean(preview)}
      onOpenChange={(open) => {
        if (!open) setPreview(null);
      }}
    >
      {preview && (
        <TypedPopoverContent
          anchor={preview.anchor}
          align="start"
          role="tooltip"
          initialFocus={false}
          finalFocus={false}
          className="pointer-events-none w-fit max-w-xs"
        >
          <div className="flex items-start gap-2">
            <Link2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <p className="break-all font-medium">{preview.label}</p>
              <p className="break-all text-xs text-muted-foreground">{preview.url}</p>
            </div>
          </div>
        </TypedPopoverContent>
      )}
    </TypedPopover>
  );
}
