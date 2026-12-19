export const dynamic = 'force-dynamic'

import { NextResponse } from 'next/server'
import { opcionesSAT } from '@/lib/mapa/corte-oficial'
import { ULTIMO_ANIO } from '@/lib/mapa/estadisticas-oficiales'
import { CACHE_SNIC } from '@/lib/mapa/cache-headers'

export async function GET(request: Request) {
  const anio = Number(new URL(request.url).searchParams.get('anio') || ULTIMO_ANIO)
  try {
    return NextResponse.json(await opcionesSAT(anio), { headers: CACHE_SNIC })
  } catch (error) {
    console.error('Error en /api/mapa/sat-opciones:', error)
    return NextResponse.json({ error: 'Error al obtener opciones' }, { status: 500 })
  }
}
