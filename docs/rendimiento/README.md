# Auditoría de rendimiento (nov. 2026)

Mediciones con `scripts/rendimiento/medir.js` (Playwright + Chromium, mediana de 5 corridas, caché desactivada).

- **Escritorio**: sin límite de red ni CPU.
- **Móvil**: 390×844, red "Slow 4G" de Lighthouse (150 ms de latencia, 1,6 Mbps de bajada), CPU 4× más lenta.
- Servidor de producción local (`next start`), sin la CDN de Vercel.

Reproducir:

```bash
npx next build && npx next start -p 3100
node scripts/rendimiento/medir.js http://127.0.0.1:3100 salida.json 5
```

## Qué cambió (rama `perf/auditoria-rendimiento`)

1. **Los datos del mapa no esperan a DuckDB.** Antes `useMapaData` salía sin pedir nada mientras DuckDB descargaba su WebAssembly (~34 MB). En móvil lento el primer pedido de datos salía a los **44,9 s**; ahora sale a los **3,1 s**. Cuando DuckDB queda listo, los datos se reemplazan por los suyos; si falla, la API ya tiene los datos.
2. **La descarga de DuckDB empieza después de `load`, con el navegador ocioso**, para no competir con la primera pintura.
3. **`recharts` (panel de estadísticas) se carga al abrir el panel**, no con la página del mapa: el JavaScript de `/mapa-del-delito` baja de 350 KB a 232 KB.

## Resultados

Ver `antes.json` y `despues.json`. Resumen de la mediana:

| Página / perfil | Métrica | Antes | Después |
|---|---|---|---|
| Mapa, escritorio | LCP | 1476 ms | 1132 ms (−23 %) |
| Mapa, escritorio y móvil | JS propio | 350 KB | 232 KB (−34 %) |
| Mapa, móvil lento | Primer pedido de datos | 44,9 s | 3,1 s |
| Mapa, móvil | LCP / FCP | 700 ms | 696 ms (sin cambio medible) |
| Mapa, móvil | Solicitudes | 16 | 19 (+3: respaldo de API y chunk del panel) |

## Pendiente

- **Compresión del WebAssembly de DuckDB**: el `duckdb-eh.wasm` pesa 34 MB sin comprimir y ~7,6 MB con gzip. Hay que confirmar en Vercel que sirve `.wasm` comprimido (no se puede medir desde la red de la sesión).
- **Teselas de Google Maps**: ~60 imágenes por visita en escritorio; no dependen del código de la app.
- **`/admin/login` en móvil**: FCP de 1,8 s, sin analizar todavía.
- **`/metodologia`**: 115 KB de JavaScript para una página mayormente estática; sin tocar.
