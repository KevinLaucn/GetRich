import type { ReactNode } from 'react';
import { ThemeProvider } from 'next-themes';

export interface ProvidersProps {
  children: ReactNode;
}

export function Providers({ children }: ProvidersProps) {
  return (
    <ThemeProvider attribute="class" defaultTheme="light" storageKey="fcj-ui-theme" enableSystem>
      {children}
    </ThemeProvider>
  );
}
