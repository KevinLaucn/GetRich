'use client';
import { cn } from 'cn';
import { useId } from 'react';

import {
  Frame,
  FrameDescription,
  FrameFooter,
  FrameHeader,
  FramePanel,
  FrameTitle,
} from '@/components/reui/frame';

export function SettingsSection({
  title,
  description,
  headerActions,
  children,
  footer,
  className,
  contentClassName,
  footerClassName,
}) {
  const heading = useId();
  return (
    <section aria-labelledby={heading} className={className}>
      <Frame spacing="default">
        <FrameHeader>
          <div className={headerActions ? 'flex items-center justify-between gap-2' : undefined}>
            <FrameTitle>
              <h2 id={heading}>{title}</h2>
            </FrameTitle>
            {headerActions}
          </div>
          {description ? <FrameDescription>{description}</FrameDescription> : null}
        </FrameHeader>
        <FramePanel fit className={contentClassName}>
          {children}
        </FramePanel>
        {footer ? (
          <FrameFooter className={cn('w-full', footerClassName)}>{footer}</FrameFooter>
        ) : null}
      </Frame>
    </section>
  );
}
