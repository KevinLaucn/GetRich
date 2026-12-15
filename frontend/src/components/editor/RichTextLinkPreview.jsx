import { useEffect, useState } from 'react';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { registerAutoLink } from '@lexical/link';
import { Link2 } from 'lucide-react';
import { Popover, PopoverContent } from '@/components/ui/popover';
import { safeRichLink } from './safe-rich-html';
import { findRichAutoLink } from './rich-text-auto-link';

const linkConfig = {
  matchers: [findRichAutoLink],
  excludeParents: [],
  changeHandlers: [],
  separatorRegex: /[.,;!?()<>\[\]，。！？；、：（）【】《》“”‘’\s]/u,
};

export function RichTextLinkPreview() {
  const [editor] = useLexicalComposerContext();
  const [preview, setPreview] = useState(null);
  useEffect(() => registerAutoLink(editor, linkConfig), [editor]);
  useEffect(() => {
    function findLink(root, target) {
      const anchor = target instanceof Element ? target.closest('a[href]') : null;
      const url = anchor && root.contains(anchor) && safeRichLink(anchor.getAttribute('href'));
      return url ? { anchor, url, label: anchor.textContent.trim() || url } : null;
    }
    function handlePointer(event) {
      setPreview(findLink(event.currentTarget, event.target));
    }
    function handleExit(event) {
      setPreview(findLink(event.currentTarget, event.relatedTarget));
    }
    function handleClick(event) {
      const link = findLink(event.currentTarget, event.target);
      if (!link) return;
      event.preventDefault();
      setPreview(link);
    }
    function clear() {
      setPreview(null);
    }
    const listeners = {
      pointerover: handlePointer,
      pointerout: handleExit,
      click: handleClick,
      keydown: clear,
      focusout: clear,
    };
    return editor.registerRootListener((root, previous) => {
      for (const [type, listener] of Object.entries(listeners)) {
        previous?.removeEventListener(type, listener);
        root?.addEventListener(type, listener);
      }
    });
  }, [editor]);

  return (
    <Popover
      open={Boolean(preview)}
      onOpenChange={(open) => {
        if (!open) setPreview(null);
      }}
    >
      {preview && (
        <PopoverContent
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
        </PopoverContent>
      )}
    </Popover>
  );
}
