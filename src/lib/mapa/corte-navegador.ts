import { abrirCorte } from './lector-corte'
import { ULTIMO_ANIO } from './estadisticas-oficiales'

export const corte = abrirCorte(async nombre => {
  // Cambiar la versión evita mezclar la caché del corte anterior con el nuevo.
  const res = await fetch('/data/' + nombre + '.parquet?corte=' + ULTIMO_ANIO)
  if (!res.ok) throw new Error('Error al cargar ' + nombre)
  return res.arrayBuffer()
})
