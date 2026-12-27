use wasm_bindgen::prelude::*;

/// Ejemplo mínimo de procesamiento de píxeles RGBA en Rust -> WebAssembly.
///
/// Recibe un `Uint8Array` (píxeles RGBA contiguos) desde JavaScript y devuelve
/// un nuevo `Uint8Array` procesado. Sustituye el bucle interno por lógica de
/// redimensionado, nitidez, cuantización o codificación (p. ej. con el crate `image`
/// o `fast_image_resize`).
///
/// Parámetros:
/// - `rgba`: buffer de entrada RGBA (longitud = `width * height * 4`).
/// - `contrast`: factor de ajuste de contraste entre `-100.0` y `100.0` (0 = sin cambios).
#[wasm_bindgen]
pub fn process_rgba_pixels(rgba: &[u8], contrast: f32) -> Vec<u8> {
    let clamped = contrast.clamp(-100.0, 100.0);
    let factor = (259.0 * (clamped + 255.0)) / (255.0 * (259.0 - clamped));

    let mut out = rgba.to_vec();
    for px in out.chunks_exact_mut(4) {
        px[0] = ((factor * (px[0] as f32 - 128.0)) + 128.0).clamp(0.0, 255.0) as u8;
        px[1] = ((factor * (px[1] as f32 - 128.0)) + 128.0).clamp(0.0, 255.0) as u8;
        px[2] = ((factor * (px[2] as f32 - 128.0)) + 128.0).clamp(0.0, 255.0) as u8;
        // px[3] (canal alfa) se conserva intacto
    }

    out
}

/// Función de ejemplo para comprobar que el módulo Wasm se cargó correctamente.
#[wasm_bindgen]
pub fn engine_name() -> String {
    String::from("loteimg-rust-wasm")
}
