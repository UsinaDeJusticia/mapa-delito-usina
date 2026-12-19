import { numeroONull, sumarConDato } from './metricas'

export const ULTIMO_ANIO = 2025

export interface ProvinciaData {
  provincia: string
  provinciaId: string
  latitud: number
  longitud: number
  totalHechos: number
  // null = la fuente no informa el dato. Ver src/lib/mapa/metricas.ts.
  totalVictimas: number | null
  victimasParcial?: boolean
  delitos: Array<{ nombre: string; hechos: number; victimas: number | null }>
}

const PROVINCIAS_CENTROIDES: Record<string, { latitud: number; longitud: number; nombre: string }> = {
  '02': { latitud: -34.6037, longitud: -58.3816, nombre: 'CABA' },
  '06': { latitud: -34.9215, longitud: -57.9545, nombre: 'Buenos Aires' },
  '10': { latitud: -28.4696, longitud: -65.7852, nombre: 'Catamarca' },
  '14': { latitud: -31.4201, longitud: -64.1888, nombre: 'Córdoba' },
  '18': { latitud: -28.4696, longitud: -57.9862, nombre: 'Corrientes' },
  '22': { latitud: -26.3864, longitud: -60.7658, nombre: 'Chaco' },
  '26': { latitud: -43.3000, longitud: -65.1000, nombre: 'Chubut' },
  '30': { latitud: -31.7413, longitud: -60.1556, nombre: 'Entre Ríos' },
  '34': { latitud: -26.1775, longitud: -58.1781, nombre: 'Formosa' },
  '38': { latitud: -24.1858, longitud: -65.2995, nombre: 'Jujuy' },
  '42': { latitud: -36.6167, longitud: -64.2833, nombre: 'La Pampa' },
  '46': { latitud: -29.4131, longitud: -66.8559, nombre: 'La Rioja' },
  '50': { latitud: -34.6299, longitud: -68.3280, nombre: 'Mendoza' },
  '54': { latitud: -27.3621, longitud: -55.9008, nombre: 'Misiones' },
  '58': { latitud: -38.9516, longitud: -68.0591, nombre: 'Neuquén' },
  '62': { latitud: -40.8135, longitud: -63.0000, nombre: 'Río Negro' },
  '66': { latitud: -24.7821, longitud: -65.4232, nombre: 'Salta' },
  '70': { latitud: -31.5375, longitud: -68.5364, nombre: 'San Juan' },
  '74': { latitud: -33.2962, longitud: -66.3280, nombre: 'San Luis' },
  '78': { latitud: -48.8154, longitud: -69.9557, nombre: 'Santa Cruz' },
  '82': { latitud: -31.6107, longitud: -60.6973, nombre: 'Santa Fe' },
  '86': { latitud: -27.7824, longitud: -64.2642, nombre: 'Santiago del Estero' },
  '90': { latitud: -26.8083, longitud: -65.2176, nombre: 'Tucumán' },
  '94': { latitud: -54.8019, longitud: -68.3030, nombre: 'Tierra del Fuego' },
}

function padId(id: string): string {
  return id.padStart(2, '0')
}

export function enrichWithCentroids(
  rows: Array<{
    provincia_id: string
    provincia_nombre: string
    total_hechos: number
    total_victimas: number | null
    tipo_delito_nombre?: string
    femicidios?: number
  }>,
  fuente: 'snic' | 'sat'
): ProvinciaData[] {
  const map = new Map<string, ProvinciaData>()

  for (const row of rows) {
    const paddedId = padId(String(row.provincia_id))
    const centroide = PROVINCIAS_CENTROIDES[paddedId]
    if (!centroide) continue

    const hechos = numeroONull(row.total_hechos) ?? 0
    const victimas = numeroONull(row.total_victimas)

    const existing = map.get(paddedId)
    if (existing) {
      existing.totalHechos += hechos
      existing.totalVictimas = sumarConDato(existing.totalVictimas, victimas)
      if (victimas === null) existing.victimasParcial = true
      if (row.tipo_delito_nombre) {
        existing.delitos.push({ nombre: row.tipo_delito_nombre, hechos, victimas })
      }
    } else {
      const delitoNombre = fuente === 'sat'
        ? 'Homicidios dolosos'
        : row.tipo_delito_nombre

      map.set(paddedId, {
        provincia: row.provincia_nombre || centroide.nombre,
        provinciaId: paddedId,
        latitud: centroide.latitud,
        longitud: centroide.longitud,
        totalHechos: hechos,
        totalVictimas: victimas,
        victimasParcial: fuente === 'snic' && !delitoNombre && victimas !== null,
        delitos: delitoNombre ? [{ nombre: delitoNombre, hechos, victimas }] : [],
      })
    }
  }

  // Sin ningún dato no hay total parcial: no hay nada que se esté sumando a medias.
  const provincias = Array.from(map.values())
  for (const p of provincias) {
    if (p.totalVictimas === null) p.victimasParcial = false
  }
  return provincias
}
