declare module 'libheif-js/libheif-wasm/libheif-bundle.mjs' {
  interface HeifImage {
    get_width(): number;
    get_height(): number;
    display(
      pixels: ImageData,
      callback: (result: ImageData | null) => void,
    ): void;
    free(): void;
  }
  export default function initHeif(): Promise<{
    HeifDecoder: new () => { decode(input: Uint8Array): HeifImage[] };
  }>;
}
