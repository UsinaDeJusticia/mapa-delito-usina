/**
 * De "González Catán, Buenos Aires" a coordenadas, con la API Georef.
 *
 * Antes solo se buscaba entre los DEPARTAMENTOS (partidos). Casi todas las
 * notas nombran una localidad, así que no la encontraba y el caso caía en el
 * centro de la provincia: en diciembre de 2026, 163 de 257 casos del mapa
 * compartían así un punto con casos de otras ciudades.
 *
 * Orden: localidad exacta → departamento exacto → asentamiento exacto →
 * coincidencia parcial única → el lugar mayor que nombre la nota ("La Reja,
 * Moreno") → centro de la provincia.
 */

const GEOREF = 'https://apis.datos.gob.ar/georef/api'

export type PrecisionGeo = 'georef:localidad' | 'georef:departamento' | 'georef:provincia'

export interface Georreferencia {
  provinciaId: string
  latitud: number
  longitud: number
  /** Nombre oficial del lugar encontrado; null si quedó a nivel provincia. */
  lugar: string | null
  precision: PrecisionGeo
}

interface Lugar {
  nombre: string
  centroide?: { lat: number; lon: number }
  departamento?: { nombre?: string | null } | null
}

type Recurso = 'localidades' | 'departamentos' | 'asentamientos'
type Pedir = (ruta: string) => Promise<Record<string, unknown> | null>

function normalizar(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9ñ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const PREFIJO = /^(ciudad( aut[oó]noma)? del?|(barrio|paraje|localidad|departamento|partido|municipio)( del?)?) /i

function sinPrefijo(texto: string): string {
  return texto.trim().replace(PREFIJO, '').trim()
}

/** "Villa Elisa (partido de La Plata)" → busca "Villa Elisa", con "La Plata" como referencia. */
export function partirLugar(texto: string): { nombre: string; referencias: string[] } {
  const partes = texto
    .split(/[(),]/)
    .map(sinPrefijo)
    .filter(p => p.length > 1)
  return { nombre: partes[0] ?? '', referencias: partes.slice(1) }
}

/** Todas las palabras de lo buscado están en el resultado: "Sáenz Peña" ⊂ "Presidencia Roque Sáenz Peña". */
function contiene(resultado: string, buscado: string): boolean {
  const palabras = new Set(normalizar(resultado).split(' '))
  return normalizar(buscado).split(' ').every(p => palabras.has(p))
}

/** Un solo lugar, o registros pegados del mismo lugar (Canning está en dos partidos). Si hay homónimos lejos, decide la referencia. */
function elegir(lugares: Lugar[], referencias: string[]): Lugar | null {
  if (lugares.length === 0) return null
  const depto = (l: Lugar) => normalizar(l.departamento?.nombre ?? '')
  const porReferencia = lugares.find(l => referencias.some(r => normalizar(r) === depto(l)))
  if (porReferencia) return porReferencia
  const { lat, lon } = lugares[0].centroide!
  const juntos = lugares.every(
    l => Math.abs(l.centroide!.lat - lat) < 0.2 && Math.abs(l.centroide!.lon - lon) < 0.2
  )
  return juntos || new Set(lugares.map(depto)).size === 1 ? lugares[0] : null
}

async function pedirGeoref(ruta: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`${GEOREF}/${ruta}`, { signal: AbortSignal.timeout(10_000) })
    if (!res.ok) {
      console.log(`⚠️ Georef respondió ${res.status} para ${ruta.slice(0, 100)}`)
      return null
    }
    return (await res.json()) as Record<string, unknown>
  } catch (error) {
    console.log(`⚠️ Georef no respondió: ${String(error).slice(0, 100)}`)
    return null
  }
}

/** Devuelve una función con caché propia: las mismas ciudades se repiten en una corrida. */
export function crearGeorreferenciador(pedir: Pedir = pedirGeoref) {
  const cache = new Map<string, Record<string, unknown>>()

  async function consultar(ruta: string): Promise<Record<string, unknown> | null> {
    const guardado = cache.get(ruta)
    if (guardado) return guardado
    const data = await pedir(ruta)
    // Un fallo de red no se guarda: la próxima nota puede tener más suerte.
    if (data) cache.set(ruta, data)
    return data
  }

  /** Lanza si Georef no contesta: no se confunde "no existe" con "no respondió". */
  async function buscar(recurso: Recurso, nombre: string, provinciaId: string): Promise<Lugar[]> {
    const data = await consultar(
      `${recurso}?nombre=${encodeURIComponent(nombre)}&provincia=${provinciaId}&max=10`
    )
    if (!data) throw new Error('Georef no respondió')
    return ((data[recurso] as Lugar[] | undefined) ?? []).filter(l => l.centroide)
  }

  return async function georreferenciar(
    provincia: string | null,
    ciudad: string | null
  ): Promise<Georreferencia | null> {
    if (!provincia) return null
    const data = await consultar(`provincias?nombre=${encodeURIComponent(provincia.trim())}&max=1`)
    const prov = (data?.provincias as Array<Lugar & { id: string }> | undefined)?.[0]
    if (!prov?.centroide) return null

    const resultado = (l: Lugar, precision: PrecisionGeo, lugar: string | null): Georreferencia => ({
      provinciaId: prov.id,
      latitud: l.centroide!.lat,
      longitud: l.centroide!.lon,
      lugar,
      precision,
    })
    const enProvincia = resultado(prov, 'georef:provincia', null)

    const { nombre, referencias } = partirLugar(ciudad ?? '')
    if (!nombre) return enProvincia

    const exactos = (lugares: Lugar[]) => lugares.filter(l => normalizar(l.nombre) === normalizar(nombre))
    const parciales = (lugares: Lugar[]) => lugares.filter(l => contiene(l.nombre, nombre))

    try {
      const localidades = await buscar('localidades', nombre, prov.id)
      const localidad = elegir(exactos(localidades), referencias)
      if (localidad) return resultado(localidad, 'georef:localidad', localidad.nombre)

      const departamento = exactos(await buscar('departamentos', nombre, prov.id))[0]
      if (departamento) return resultado(departamento, 'georef:departamento', departamento.nombre)

      const asentamientos = await buscar('asentamientos', nombre, prov.id)
      const aproximado =
        elegir(exactos(asentamientos), referencias) ??
        elegir(parciales(localidades), referencias) ??
        elegir(parciales(asentamientos), referencias)
      if (aproximado) return resultado(aproximado, 'georef:localidad', aproximado.nombre)

      // La nota nombra un barrio que Georef no tiene, pero también su ciudad o partido.
      for (const referencia of referencias) {
        const ciudades = await buscar('localidades', referencia, prov.id)
        const mayor = elegir(ciudades.filter(l => normalizar(l.nombre) === normalizar(referencia)), [])
        if (mayor) return resultado(mayor, 'georef:localidad', mayor.nombre)
        const deps = await buscar('departamentos', referencia, prov.id)
        const dep = deps.find(d => normalizar(d.nombre) === normalizar(referencia))
        if (dep) return resultado(dep, 'georef:departamento', dep.nombre)
      }
    } catch {
      // Queda en la provincia; la próxima corrida lo vuelve a intentar.
    }
    return enProvincia
  }
}
