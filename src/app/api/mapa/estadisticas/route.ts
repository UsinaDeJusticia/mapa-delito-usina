export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { estadisticas } from '@/lib/mapa/corte-oficial'
import { ULTIMO_ANIO } from '@/lib/mapa/estadisticas-oficiales'
import { CACHE_SNIC, CACHE_MEDIOS } from '@/lib/mapa/cache-headers'

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams
  const anio = parseInt(searchParams.get('anio') || String(ULTIMO_ANIO))
  const tipoDelitoId = searchParams.get('tipo_delito_id') || undefined
  const fuente = searchParams.get('fuente') === 'sat' ? 'sat' : 'snic'

  // Filtros SAT
  const sexo = searchParams.get('sexo') || undefined
  const arma = searchParams.get('arma') || undefined
  const vinculo = searchParams.get('vinculo') || undefined
  const lugar = searchParams.get('lugar') || undefined

  try {
    const data = await estadisticas(anio, fuente, tipoDelitoId, { sexo, arma, vinculo, lugar })
    const cacheHeaders = fuente === 'snic' ? CACHE_SNIC : CACHE_MEDIOS
    return NextResponse.json({
      anio,
      fuente,
      ...data,
      totalRegistros: data.provincias.length,
    }, { headers: cacheHeaders })
  } catch (error) {
    console.error('Error en /api/mapa/estadisticas:', error)
    return NextResponse.json({ error: 'Error al obtener estadísticas' }, { status: 500 })
  }
}
