# Motor WebAssembly en Rust (scaffolding)

Este directorio contiene la estructura base de un crate en Rust compilable a WebAssembly con `wasm-bindgen`, listo para sustituir o complementar el motor actual basado en Canvas + `@jsquash/*` cuando necesites procesamiento de píxeles a medida (filtros, nitidez, cuantización, codecs custom, etc.).

## Requisitos previos

```bash
# Instalar Rust y Cargo (si no están disponibles)
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh

# Añadir target WebAssembly
rustup target add wasm32-unknown-unknown

# Instalar wasm-pack
cargo install wasm-pack
```

## Compilar para la web

Desde la raíz del proyecto:

```bash
cd rust-engine
wasm-pack build --target web --release --out-dir ../src/lib/engines/rust-pkg
```

Si quieres optimizar aún más el binario `.wasm`, puedes ejecutar `wasm-opt` (incluido en Binaryen o automáticamente por `wasm-pack`):

```bash
wasm-opt -Oz ../src/lib/engines/rust-pkg/loteimg_rust_engine_bg.wasm \
  -o ../src/lib/engines/rust-pkg/loteimg_rust_engine_bg.wasm
```

## Cómo integrarlo en el orquestador

1. Crea un adaptador `src/lib/engines/rustEngine.ts` que haga carga diferida (*lazy import*):

```ts
let initPromise: Promise<typeof import('./rust-pkg/loteimg_rust_engine.js')> | null = null;

async function loadRustEngine() {
  if (!initPromise) {
    initPromise = (async () => {
      const mod = await import('./rust-pkg/loteimg_rust_engine.js');
      await mod.default();
      return mod;
    })();
  }
  return initPromise;
}

export async function applyRustContrast(imageData: ImageData, contrast: number): Promise<ImageData> {
  const rust = await loadRustEngine();
  const input = new Uint8Array(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength);
  const output = rust.process_rgba_pixels(input, contrast);
  return new ImageData(new Uint8ClampedArray(output), imageData.width, imageData.height);
}
```

2. Conéctalo dentro de `src/lib/imageProcessor.ts` entre `renderImagePipeline(...)` y la fase de codificación.
3. Mantén `src/lib/engines/rust-pkg/` fuera de `optimizeDeps` en `astro.config.mjs` si Vite intenta preempaquetarlo.
