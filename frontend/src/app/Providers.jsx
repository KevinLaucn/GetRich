import { ThemeProvider } from 'next-themes';
export function Providers({ children }) {
  return (
    <ThemeProvider attribute="class" defaultTheme="light" storageKey="fcj-ui-theme" enableSystem>
      {children}
    </ThemeProvider>
  );
}
