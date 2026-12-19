export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { principales } from '@/lib/mapa/corte-oficial'
import { ULTIMO_ANIO } from '@/lib/mapa/estadisticas-oficiales'
import { CACHE_SNIC } from '@/lib/mapa/cache-headers'

/**
 * GET /api/mapa/delitos-provincia?provincia_id=06&anio=2025
 * 
 * Devuelve los top delitos de una provincia para un año,
 * según el corte oficial publicado.
 */
export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams
  const provinciaId = searchParams.get('provincia_id')
  const anio = parseInt(searchParams.get('anio') || String(ULTIMO_ANIO))

  if (!provinciaId) {
    return NextResponse.json({ error: 'provincia_id requerido' }, { status: 400 })
  }

  try {
    const delitos = await principales(anio, provinciaId)
    return NextResponse.json({ delitos }, { headers: CACHE_SNIC })
  } catch (error) {
    console.error('Error en /api/mapa/delitos-provincia:', error)
    return NextResponse.json({ error: 'Error al obtener delitos' }, { status: 500 })
  }
}
