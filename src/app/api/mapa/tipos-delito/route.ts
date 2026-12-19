export const dynamic = 'force-dynamic'

import { NextResponse } from 'next/server'
import { tipos as tiposDelCorte } from '@/lib/mapa/corte-oficial'
import { CACHE_SNIC } from '@/lib/mapa/cache-headers'

export async function GET(request: Request) {
  try {
    const anio = new URL(request.url).searchParams.get('anio')
    const tipos = await tiposDelCorte(anio ? Number(anio) : undefined)
    return NextResponse.json({ tipos }, { headers: CACHE_SNIC })
  } catch (error) {
    console.error('Error en /api/mapa/tipos-delito:', error)
    return NextResponse.json({ error: 'Error al obtener tipos' }, { status: 500 })
  }
}
