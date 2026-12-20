/// <reference types="vite/client" />
declare module '@contracts/*' {
  const value: Record<string, unknown>;
  export default value;
}
declare module 'utif' {
  interface ImageFrame {
    t256?: number[];
    t257?: number[];
  }
  const UTIF: {
    decode(buf: ArrayBuffer): ImageFrame[];
    decodeImage(buf: ArrayBuffer, ifd: ImageFrame): void;
    toRGBA8(ifd: ImageFrame): Uint8Array;
  };
  export default UTIF;
}
