import { createContext, useState, type ReactNode } from 'react';
import { ThemeProvider } from 'next-themes';
import { DesktopTitleBar } from '@/features/desktop/DesktopTitleBar';
import { isDesktopRuntime, isWindowsDesktopRuntime } from '@/lib/platform';

export const TitleBarNavigationHost = createContext<HTMLDivElement | null>(null);

export interface ProvidersProps {
  children: ReactNode;
}

export function Providers({ children }: ProvidersProps) {
  const [navigationHost, setNavigationHost] = useState<HTMLDivElement | null>(null);
  return (
    <ThemeProvider attribute="class" defaultTheme="light" storageKey="fcj-ui-theme" enableSystem>
      {isDesktopRuntime() ? (
        <div
          className="desktop-window"
          data-platform={isWindowsDesktopRuntime() ? 'windows' : undefined}
        >
          <DesktopTitleBar navigationRef={setNavigationHost} />
          <TitleBarNavigationHost.Provider value={navigationHost}>
            {children}
          </TitleBarNavigationHost.Provider>
        </div>
      ) : (
        children
      )}
    </ThemeProvider>
  );
}
