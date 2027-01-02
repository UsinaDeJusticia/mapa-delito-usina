export const dynamic = 'force-dynamic'

import { NextResponse } from 'next/server'
import { prisma } from '@/lib/mapa/queries'

export async function GET() {
  const hechos = await prisma.$queryRaw<Array<{
    id: string
    titulo: string | null
    medio: string | null
    url_cobertura: string | null
    provincia: string | null
    ciudad: string | null
    latitud: number
    longitud: number
    fecha_hecho: Date | null
    confianza: string
    tipo_delito: string | null
    codigo_snic: string | null
    femicidio: boolean
    categoria: string | null
    ubicacion_aproximada: boolean
  }>>`
    SELECT * FROM (
      SELECT DISTINCT ON (hd.id)
        hd.id::text,
        cm.titulo,
        cm.medio,
        cm.url AS url_cobertura,
        u.provincia,
        u.departamento AS ciudad,
        u.latitud,
        u.longitud,
        hd.fecha_hecho,
        hd.confianza::text,
        td.nombre AS tipo_delito,
        td.codigo_snic,
        COALESCE(hd.femicidio, '') = 'Si' AS femicidio,
        clasif.categoria,
        COALESCE(u.fuente_ubicacion, '') = 'georef:provincia' AS ubicacion_aproximada
      FROM hechos_delictivos hd
      LEFT JOIN coberturas_mediaticas cm ON cm.hecho_delictivo_id = hd.id
      LEFT JOIN ubicaciones u ON hd.ubicacion_id = u.id
      LEFT JOIN tipos_delito td ON hd.tipo_delito_id = td.id
      LEFT JOIN LATERAL (
        SELECT COALESCE(rp.clasificacion_humana, rp.clasificacion_llm) AS categoria
        FROM revisiones_pipeline rp
        WHERE rp.hecho_id = hd.id
        ORDER BY (rp.clasificacion_humana IS NOT NULL) DESC, rp.revisado_at DESC
        LIMIT 1
      ) clasif ON true
      WHERE hd.confianza IN ('VERIFICADO', 'PRELIMINAR')
        AND hd.es_agregado = false
        AND u.latitud IS NOT NULL
        AND u.longitud IS NOT NULL
        AND hd.fecha_hecho >= NOW() - INTERVAL '90 days'
        -- Fuera los descartados. Manda la última revisión humana; si no hubo, la
        -- última clasificación automática. Se mira solo la última a propósito:
        -- un caso marcado 'no_es_homicidio' y después corregido vuelve al mapa.
        -- 'en_duda' = no está claro que haya sido un homicidio: tampoco se muestra
        -- hasta que una nota nueva o una persona lo aclare.
        AND COALESCE(clasif.categoria, '') NOT IN ('no_es_homicidio', 'en_duda')
        -- Código SNIC 0 = "Muerte violenta en investigación": cuerpos hallados
        -- sin causa determinada. Se guardan y van a la cola de revisión, pero
        -- no se muestran en el mapa público hasta que se confirme que son un
        -- homicidio: ahí tipo_delito_id pasa al código 1 y el pin aparece solo.
        AND COALESCE(td.codigo_snic, '') <> '0'
        -- Casos que el pipeline marcó como dudosos (el deduplicador no pudo
        -- decidir, el LLM no estaba seguro de la provincia, etc.) no salen
        -- en el mapa público hasta que los confirma la clasificación automática
        -- (mantenimiento.ts) o una persona (/api/admin/revisiones).
        AND hd.requiere_revision = false
      ORDER BY hd.id, cm.created_at DESC
    ) sub
    ORDER BY sub.fecha_hecho DESC
    LIMIT 500
  `

  const response = NextResponse.json({
    hechos: hechos.map(h => ({
      ...h,
      id: String(h.id),
      fecha_hecho: h.fecha_hecho?.toISOString().slice(0, 10) ?? null,
      latitud: Number(h.latitud),
      longitud: Number(h.longitud),
    })),
    total: hechos.length,
  })

  response.headers.set('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600')
  return response
}
