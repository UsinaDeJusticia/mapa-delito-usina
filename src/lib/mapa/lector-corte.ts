/** La API y el navegador consultan el mismo corte de datos oficiales. */
import { parquetReadObjects } from 'hyparquet'
import { enrichWithCentroids } from './estadisticas-oficiales'
import { sumarConDato } from './metricas'
import ids from './ids-snic.json'

interface Total {
  provincia_id: string
  provincia_nombre: string
  anio: number
  total_hechos: number
  total_victimas: number | null
}
interface Delito extends Total {
  tipo_delito_id: string
  tipo_delito_nombre: string
}
interface FilaSAT {
  anio: number
  provincia_id: string
  provincia: string
  cantidad_victimas: number
  latitud: number | null
  longitud: number | null
  grupo: number | null
  victima_sexo: string | null
  medio_comision: string | null
  vinculo: string | null
  lugar_hecho: string | null
  femicidio: string | null
}

export function abrirCorte(leer: (nombre: string) => Promise<ArrayBuffer>) {
  function archivo<T>(nombre: string) {
    let cache: Promise<T[]> | undefined
    return () => {
      cache ??= leer(nombre)
        .then(buffer => parquetReadObjects({ file: buffer }) as Promise<T[]>)
        .catch(error => {
          cache = undefined
          throw error
        })
      return cache
    }
  }

  const totales = archivo<Total>('snic_provincia')
  const detalle = archivo<Delito>('snic_provincia_delito')
  const homicidios = archivo<Total>('sat_provincia')
  const micro = archivo<FilaSAT>('hechos_sat')
  const anios = archivo<{ fuente: string; anio: number }>('anios_disponibles')
  const filtros = {
    sexo: 'victima_sexo', arma: 'medio_comision', vinculo: 'vinculo', lugar: 'lugar_hecho',
  } as const
  type Filtros = Partial<Record<keyof typeof filtros, string>>

  async function opcionesSAT(anio: number) {
    const filas = (await micro()).filter(r => r.anio === anio)
    return Object.fromEntries(Object.entries({ ...filtros, femicidio: 'femicidio' } as const)
      .map(([nombre, campo]) => {
        const grupos = new Map<string, number>()
        for (const fila of filas) {
          const valor = fila[campo]
          if (valor) grupos.set(valor, (grupos.get(valor) ?? 0) + fila.cantidad_victimas)
        }
        return [nombre, Array.from(grupos, ([valor, total]) => ({ valor, total }))
          .sort((a, b) => b.total - a.total)]
      }))
  }

  async function satFiltrado(anio: number, opciones: Filtros) {
    const resultado = new Map<string, Total>()
    const vistos = new Set<number>()
    const activos = (Object.keys(filtros) as (keyof Filtros)[]).filter(k => opciones[k])
    for (const r of await micro()) {
      if (r.anio !== anio || activos.some(k => r[filtros[k]] !== opciones[k])) continue
      const total = resultado.get(r.provincia_id) ?? {
        provincia_id: r.provincia_id, provincia_nombre: r.provincia, anio,
        total_hechos: 0, total_victimas: null,
      }
      // Aplicar el filtro antes de contar los hechos con más de una víctima.
      if (r.grupo === null || !vistos.has(r.grupo)) total.total_hechos++
      if (r.grupo !== null) vistos.add(r.grupo)
      total.total_victimas = sumarConDato(total.total_victimas, r.cantidad_victimas)
      resultado.set(r.provincia_id, total)
    }
    return Array.from(resultado.values())
  }

  async function estadisticas(anio: number, fuente: 'snic' | 'sat', id?: string, opciones: Filtros = {}) {
    let filas: Total[]
    if (fuente === 'sat') {
      filas = Object.values(opciones).some(Boolean)
        ? await satFiltrado(anio, opciones)
        : (await homicidios()).filter(r => r.anio === anio)
    } else {
      filas = id
        ? (await detalle()).filter(r => r.anio === anio && r.tipo_delito_id === id)
        : (await totales()).filter(r => r.anio === anio)
    }
    return {
      provincias: enrichWithCentroids(filas.sort((a, b) => a.provincia_nombre.localeCompare(b.provincia_nombre, 'es')), fuente),
      aniosDisponibles: (await anios()).filter(a => a.fuente === fuente).map(a => a.anio),
    }
  }

  async function principales(anio: number, provincia: string) {
    return (await detalle()).filter(d => d.anio === anio && d.provincia_id === provincia)
      .sort((a, b) => b.total_hechos - a.total_hechos).slice(0, 10)
      .map(d => ({ nombre: d.tipo_delito_nombre, hechos: d.total_hechos, victimas: d.total_victimas }))
  }

  function categoria(codigo: string) {
    const n = Number(codigo.split('_')[0])
    if (n === 3 || n === 6) return 'VIAL'
    if (n <= 8) return 'CONTRA_PERSONAS'
    if (n === 10 || n === 11) return 'CONTRA_INTEGRIDAD_SEXUAL'
    if (n === 13 || n === 14) return 'CONTRA_LIBERTAD'
    if (n >= 15 && n <= 21) return 'CONTRA_PROPIEDAD'
    return n === 28 ? 'ESTUPEFACIENTES' : 'OTROS'
  }

  async function tipos(anio?: number) {
    const nombres = new Map<string, string>()
    for (const r of await detalle()) {
      if (anio === undefined || r.anio === anio) nombres.set(r.tipo_delito_id, r.tipo_delito_nombre)
    }
    return Object.entries(ids).filter(([, id]) => nombres.has(id))
      .map(([codigoSnic, id]) => ({ id, codigoSnic, nombre: nombres.get(id)!, categoria: categoria(codigoSnic) }))
  }

  async function getTendencias(codigo: string, provincia?: string) {
    const tipoDelito = (await tipos()).find(t => t.codigoSnic === codigo)
    if (!tipoDelito) return null
    const serie = new Map<number, { anio: number; hechos: number; victimas: number | null }>()
    for (const d of await detalle()) {
      if (d.tipo_delito_id !== tipoDelito.id || (provincia && d.provincia_id !== provincia)) continue
      const punto = serie.get(d.anio) ?? { anio: d.anio, hechos: 0, victimas: null }
      punto.hechos += d.total_hechos
      punto.victimas = sumarConDato(punto.victimas, d.total_victimas)
      serie.set(d.anio, punto)
    }
    return { tipoDelito, serie: Array.from(serie.values(), punto => {
      const anterior = serie.get(punto.anio - 1)?.hechos
      return { ...punto, variacionInteranual: anterior
        ? Math.round((punto.hechos - anterior) * 1000 / anterior) / 10 : null }
    }) }
  }

  return { estadisticas, opcionesSAT, principales, tipos, getTendencias, micro }
}
