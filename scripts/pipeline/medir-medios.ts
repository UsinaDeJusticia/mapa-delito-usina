/**
 * Mide qué medios se pueden leer sin navegador, con el mismo código que usa la
 * corrida: cuántas notas muestra la sección, cuánto texto da una nota y de
 * cuándo es. Sirve para decidir el `activo` de cada uno. No usa la base ni el LLM.
 *
 *   npm run medios:medir              # todos
 *   npm run medios:medir -- rosario3  # uno o varios ids
 */

import { MEDIOS, type MedioConfig } from '../../src/config/medios-pipeline'
import { interpretarFechaPublicacion } from '../../src/lib/pipeline/browser-cmd'
import { bajarPagina, enlacesDeSeccion, extraerNota, MINIMO_ENLACES } from '../../src/lib/pipeline/lectura-directa'
import { crearLimite } from '../../src/lib/pipeline/paralelo'

async function medir(medio: MedioConfig) {
  const fila = { id: medio.id, activo: medio.activo !== false, sirve: false, notas: 0, texto: 0, fecha: '', problema: '' }
  try {
    const enlaces = enlacesDeSeccion(await bajarPagina(medio.urlPoliciales || medio.url || ''))
    fila.notas = enlaces.length
    // Los primeros suelen ser del menú: se prueba uno del medio y otro más abajo.
    for (const enlace of [enlaces[Math.floor(enlaces.length / 3)], enlaces[Math.floor(enlaces.length / 2)]]) {
      if (!enlace) continue
      const nota = extraerNota(await bajarPagina(enlace.url))
      if (nota.texto.length <= fila.texto) continue
      fila.texto = nota.texto.length
      fila.fecha = interpretarFechaPublicacion(nota.publicada)?.toISOString().slice(0, 10) ?? ''
    }
    fila.sirve = fila.notas >= MINIMO_ENLACES && fila.texto >= 400
  } catch (error) {
    const causa = (error as { cause?: { code?: string } }).cause?.code
    fila.problema = causa ?? String(error).slice(0, 60)
  }
  return fila
}

async function main() {
  const ids = process.argv.slice(2)
  const conLimite = crearLimite(10)
  const medios = ids.length > 0 ? MEDIOS.filter(m => ids.includes(m.id)) : MEDIOS
  console.table(await Promise.all(medios.map(m => conLimite(() => medir(m)))))
}

void main()
