/// <reference types="vite/client" />
declare module '@contracts/*' {
  const value: Record<string, unknown>;
  export default value;
}
