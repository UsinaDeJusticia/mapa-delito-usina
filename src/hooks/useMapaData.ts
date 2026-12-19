'use client'

import { useState, useEffect } from 'react'
import { corte } from '@/lib/mapa/corte-navegador'
import type { FiltrosActivos } from '@/components/mapa/FiltrosSAT'
import type { ProvinciaData } from '@/lib/mapa/estadisticas-oficiales'

interface MapaDataResult {
  provincias: ProvinciaData[]
  aniosDisponibles: number[]
  loading: boolean
  error: string | null
  source: 'parquet' | 'api' | null
}

async function fetchFromAPI(
  anio: number,
  fuente: 'snic' | 'sat',
  tipoDelitoId?: string,
  filtrosSAT?: FiltrosActivos,
  signal?: AbortSignal
): Promise<{ provincias: ProvinciaData[]; aniosDisponibles: number[] }> {
  const params = new URLSearchParams()
  params.set('anio', String(anio))
  params.set('fuente', fuente)
  if (tipoDelitoId) params.set('tipo_delito_id', tipoDelitoId)
  if (fuente === 'sat' && filtrosSAT) {
    if (filtrosSAT.sexo) params.set('sexo', filtrosSAT.sexo)
    if (filtrosSAT.arma) params.set('arma', filtrosSAT.arma)
    if (filtrosSAT.vinculo) params.set('vinculo', filtrosSAT.vinculo)
    if (filtrosSAT.lugar) params.set('lugar', filtrosSAT.lugar)
  }

  const res = await fetch(`/api/mapa/estadisticas?${params}`, { signal })
  if (!res.ok) throw new Error('API error')
  const data = await res.json()
  return {
    provincias: data.provincias,
    aniosDisponibles: data.aniosDisponibles,
  }
}

export function useMapaData(
  anio: number,
  fuente: 'snic' | 'sat',
  tipoDelitoId?: string,
  filtrosSAT?: FiltrosActivos
): MapaDataResult {
  const [result, setResult] = useState<MapaDataResult>({
    provincias: [],
    aniosDisponibles: [],
    loading: true,
    error: null,
    source: null,
  })
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setResult(prev => ({ ...prev, loading: true, error: null }))

    async function cargar() {
      try {
        const data = await corte.estadisticas(anio, fuente, tipoDelitoId, filtrosSAT)
        if (!signal.aborted) setResult({ ...data, loading: false, error: null, source: 'parquet' })
      } catch {
        if (signal.aborted) return
        try {
          const data = await fetchFromAPI(anio, fuente, tipoDelitoId, filtrosSAT, signal)
          if (!signal.aborted) setResult({ ...data, loading: false, error: null, source: 'api' })
        } catch {
          if (!signal.aborted) {
            setResult(prev => ({ ...prev, provincias: [], source: null, loading: false,
              error: 'No se pudieron cargar las estadísticas del año seleccionado.' }))
          }
        }
      }
    }

    cargar()
    return () => controller.abort()
  }, [anio, fuente, tipoDelitoId, filtrosSAT])

  return result
}
