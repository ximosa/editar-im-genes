# Webgae-Img

Aplicación web **100 % en el cliente** para comprimir, convertir y editar imágenes por lotes directamente en el navegador. Ningún archivo sale del equipo del usuario: sin backend, sin subidas y sin seguimiento.

Construida con **Astro 7**, **TypeScript**, **Tailwind CSS 4**, **Web Workers**, **WebAssembly** (`@jsquash/*` bajo demanda) y **`fflate`**.

---

## Características principales

### Carga y gestión por lotes
- Arrastrar y soltar archivos o **carpetas completas** (conservando la estructura de subcarpetas en la exportación).
- Selector múltiple de archivos, selector de carpeta y pegado rápido de capturas con **`Ctrl+V`**.
- Formatos admitidos: **PNG, JPEG, WebP y AVIF**, con validación por archivo y manejo de errores no bloqueante.
- Lista de cola con miniatura, dimensiones y peso original, comparativa tras procesar (`original → final` y `%` de ahorro), estado y progreso individual/global.

### Controles de edición y compresión
- **Preajustes rápidos** integrados (*Web / Blog*, *Miniatura*, *Máximo ahorro AVIF*) y **preajustes personalizados** guardados en `localStorage`.
- **Formato y calidad:** salida en WebP, JPEG, PNG y **AVIF**, control deslizante de calidad (`1–100`), modo `Auto / Rápido` o `Alta calidad Wasm`.
- **Peso objetivo máximo (KB):** ajuste automático de calidad mediante búsqueda binaria para quedar por debajo del límite indicado.
- **Optimización PNG sin pérdida:** compresión real mediante **Oxipng** en WebAssembly (`@jsquash/oxipng`).
- **Redimensionado y `srcset`:** ancho/alto máximo manteniendo proporción, opción *No agrandar imágenes más pequeñas* y generación de múltiples anchos responsive con código HTML `<picture>`/`srcset` listo para copiar.
- **Recorte y punto focal:** proporciones *Libre*, `1:1`, `4:3`, `16:9` y `9:16` (tipo `cover`) con **encuadre manual arrastrable** en la vista previa en vivo antes de procesar.
- **Marca de agua:** texto personalizado, posición (centro o 4 esquinas), tamaño relativo y opacidad con previsualización en tiempo real.
- **Ajustes individuales por imagen:** sobrescribe formato, calidad, peso objetivo, recorte, tamaño máximo o nombre base en una foto concreta sin alterar el resto del lote.
- **Metadatos EXIF:** eliminados por defecto al recodificar (mayor privacidad); opción para conservar el segmento EXIF/APP1 en exportaciones JPEG.

### Procesamiento, resultados y exportación
- Procesamiento en segundo plano en un **Web Worker** (`src/workers/image.worker.ts`) con concurrencia configurable (`1–4`), cancelación inmediata y reintento por archivo fallido.
- **Fallback automático** a Canvas en el hilo principal si el navegador no soporta `OffscreenCanvas` en workers.
- **Modal de vista previa dual:** previsualización en vivo antes de procesar y **comparador interactivo antes/después** con deslizador una vez procesada.
- **Plantillas de renombrado:** variables `{nombre}`, `{sufijo}`, `{ancho}`, `{alto}`, `{n}` y `{formato}`.
- Descarga individual, **guardado directo en carpeta** (File System Access API en navegadores compatibles) y descarga en **`.zip`** con `fflate`.
- Liberación automática de memoria revocando todas las URLs creadas con `URL.createObjectURL`.

### PWA y modo sin conexión
- Incluye `manifest.webmanifest`, `sw.js`, iconos PNG (`192x192`, `512x512`, `maskable` y `apple-touch-icon.png`), aviso discreto de modo offline y botón integrado **Instalar app** (con guía para iOS Safari).

---

## Arquitectura del proyecto

```text
/
├── public/
│   ├── _headers               # Cabeceras COOP/COEP y caché inmutable para .wasm / _astro/*
│   ├── manifest.webmanifest   # Manifiesto PWA
│   ├── sw.js                  # Service Worker (caché offline)
│   └── *.png / *.svg / *.ico  # Iconos de aplicación y favicon
├── rust-engine/               # Scaffolding listo para compilar con wasm-pack (Rust/wasm-bindgen)
│   ├── Cargo.toml
│   ├── src/lib.rs
│   └── README.md
├── src/
│   ├── components/
│   │   ├── SidebarControls.astro   # Panel global de edición y preajustes
│   │   ├── PreviewModal.astro      # Vista previa en vivo, encuadre y comparador antes/después
│   │   └── JobOverrideModal.astro  # Ajustes individuales por imagen
│   ├── lib/
│   │   ├── engines/
│   │   │   ├── canvasEngine.ts     # Motor nativo OffscreenCanvas / HTMLCanvasElement (sRGB)
│   │   │   ├── wasmEngine.ts       # Carga diferida monohilo de @jsquash (AVIF, WebP, Oxipng)
│   │   │   └── exifHelper.ts       # Extracción e inyección segura de APP1/EXIF en JPEG
│   │   ├── imageProcessor.ts       # Orquestador: decode → crop → resize → watermark → encode
│   │   ├── workerPool.ts           # Cola con concurrencia controlada y fallback sin Wasm duplicado
│   │   ├── zipExporter.ts          # Empaquetado ZIP (fflate) y guardado en carpeta
│   │   ├── storage.ts              # Persistencia en localStorage (configuración y preajustes)
│   │   ├── pwa.ts                  # Registro del Service Worker, estado offline e instalación
│   │   ├── types.ts                # Tipos compartidos, valores por defecto y preajustes
│   │   ├── utils.ts                # Utilidades de formato, plantillas, geometría y srcset
│   │   └── app.ts                  # Controlador principal de la interfaz
│   ├── pages/
│   │   └── index.astro             # Página principal en español
│   ├── styles/
│   │   └── global.css              # Tokens de diseño y estilos globales Tailwind v4
│   └── workers/
│       └── image.worker.ts         # Web Worker ES (único punto que importa los codecs Wasm)
├── astro.config.mjs                # Salida estática, Vite worker ES y optimizeDeps.exclude
└── wrangler.jsonc                  # Configuración para Cloudflare Workers (Static Assets)
```

> Los codecs WebAssembly (`@jsquash/avif`, `@jsquash/webp` y `@jsquash/oxipng`) se importan **bajo demanda y únicamente desde el Web Worker**, lo que mantiene ligero el bundle inicial y evita duplicar binarios `.wasm` en `dist/`. Además, se usan compilaciones **monohilo** para evitar errores de workers anidados en distintos navegadores.

---

## Comandos

| Comando | Acción |
| :--- | :--- |
| `npm install` | Instala las dependencias del proyecto |
| `npm run dev` | Inicia el servidor de desarrollo en `http://0.0.0.0:3000` |
| `npm run check` | Ejecuta el chequeo estricto de TypeScript (`tsc --noEmit`) |
| `npm run build` | Genera la salida estática en `./dist/` |
| `npm run preview` | Previsualiza localmente la compilación de `./dist/` |

---

## Despliegue en Cloudflare

El proyecto genera una salida **100 % estática** (`output: 'static'`) en `dist/`, junto con `public/_headers` (COOP/COEP, MIME `application/wasm` y caché inmutable para `_astro/*` y `*.wasm`; revalidación inmediata para `/sw.js`).

- **Cloudflare Pages:**
  - *Build command:* `npm run build`
  - *Build output directory:* `dist`
- **Cloudflare Workers (Static Assets):**
  - Ya incluye `wrangler.jsonc` apuntando a `./dist`.
  - Prueba local con cabeceras reales: `npm run build && npx wrangler dev`
  - Despliegue: `npm run build && npx wrangler deploy`

---

## Motor opcional en Rust (`rust-engine/`)

El directorio `rust-engine/` contiene la base de un crate en Rust con `wasm-bindgen` listo para compilar mediante `wasm-pack build --target web` si deseas añadir o sustituir filtros y procesamiento de píxeles propios. Consulta `rust-engine/README.md` para ver los pasos de compilación e integración.
