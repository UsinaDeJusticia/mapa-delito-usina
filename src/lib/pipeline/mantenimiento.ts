/**
 * Lo que la corrida diaria hace sobre los casos ya cargados, sin que nadie
 * tenga que entrar al panel: ubicar los que quedaron en el centro de la
 * provincia y clasificar los que ninguna persona revisó.
 *
 * Cada clasificación queda en revisiones_pipeline con clasificacion_llm y sin
 * clasificacion_humana. Si una persona revisa el caso, su decisión manda y
 * este paso no lo vuelve a tocar.
 */

import type { PrismaClient } from '@prisma/client'
import { clasificarCaso, type Decision, type NotaDelCaso } from './clasificador'
import { crearGeorreferenciador } from './georreferenciar'
import { crearLimite } from './paralelo'

type Log = (emoji: string, mensaje: string) => void

export interface OpcionesMantenimiento {
  dryRun: boolean
  log: Log
  /** Texto completo de las notas leídas en esta corrida, por URL. En la base solo queda el resumen. */
  textos?: Map<string, string>
  maxCasos?: number
  maxMinutos?: number
}

// ─── Ubicaciones ────────────────────────────

/**
 * Desde el 25/09/2026 la localidad guardada es la de la nota. Antes, dos casos
 * de distintas ciudades podían compartir la etiqueta: esos no se tocan.
 */
const ETIQUETAS_CONFIABLES_DESDE = new Date('2026-09-26T00:00:00Z')

export async function reubicarCasos(
  prisma: PrismaClient,
  { dryRun, log }: OpcionesMantenimiento,
  georreferenciar = crearGeorreferenciador()
): Promise<number> {
  const casos = await prisma.hechoDelictivo.findMany({
    where: {
      esAgregado: false,
      createdAt: { gte: ETIQUETAS_CONFIABLES_DESDE },
      coberturas: { some: {} },
      ubicacion: { fuenteUbicacion: 'georef:provincia', departamento: { not: null } },
    },
    select: { id: true, ubicacion: true },
    orderBy: { fechaHecho: 'desc' },
    take: 500,
  })

  let movidos = 0
  for (const { id, ubicacion: vieja } of casos) {
    const geo = await georreferenciar(vieja.provincia, vieja.departamento)
    if (!geo || geo.precision === 'georef:provincia') continue
    movidos++
    log('📍', `${vieja.departamento}, ${vieja.provincia} → ${geo.lugar} (${geo.precision})`)
    if (dryRun) continue
    const datos = {
      provinciaId: geo.provinciaId,
      latitud: geo.latitud,
      longitud: geo.longitud,
      departamento: geo.lugar,
      fuenteUbicacion: geo.precision,
    }
    const nueva =
      (await prisma.ubicacion.findFirst({ where: datos })) ??
      (await prisma.ubicacion.create({
        data: { ...datos, provincia: vieja.provincia, localidad: vieja.localidad, direccion: vieja.direccion },
      }))
    await prisma.hechoDelictivo.update({ where: { id }, data: { ubicacionId: nueva.id } })
  }
  return movidos
}

// ─── Clasificación ──────────────────────────

const CASOS_A_LA_VEZ = 6
/** Más que los casos en curso: un corte breve los hace fallar a todos juntos. */
const FALLOS_PARA_CORTAR = CASOS_A_LA_VEZ + 3

interface CasoPendiente {
  id: string
  frenado: boolean
  notas: Array<{ medio: string; titulo: string; resumen: string | null; url: string }>
}

/** Casos sin revisión humana que nunca se clasificaron, o que tienen una nota nueva desde entonces. */
function casosPendientes(prisma: PrismaClient, limite: number): Promise<CasoPendiente[]> {
  return prisma.$queryRaw<CasoPendiente[]>`
    SELECT hd.id, notas.lista AS notas,
      (hd.requiere_revision AND EXISTS (
        SELECT 1 FROM hechos_delictivos otro
        WHERE otro.id <> hd.id AND otro.es_agregado = false
          AND otro.ubicacion_id = hd.ubicacion_id
          AND otro.fecha_hecho BETWEEN hd.fecha_hecho - 3 AND hd.fecha_hecho + 3)) AS frenado
    FROM hechos_delictivos hd
    JOIN fuentes f ON f.id = hd.fuente_id AND f.tipo = 'PERIODISTICA'
    JOIN tipos_delito td ON td.id = hd.tipo_delito_id
    JOIN LATERAL (
      SELECT json_agg(json_build_object('medio', c.medio, 'titulo', c.titulo, 'resumen', c.resumen, 'url', c.url)
                      ORDER BY c.created_at DESC) AS lista,
             MAX(c.created_at) AS ultima
      FROM coberturas_mediaticas c
      WHERE c.hecho_delictivo_id = hd.id
    ) notas ON notas.ultima IS NOT NULL
    LEFT JOIN LATERAL (
      SELECT MAX(rp.revisado_at) AS fecha, bool_or(rp.clasificacion_humana IS NOT NULL) AS humana
      FROM revisiones_pipeline rp
      WHERE rp.hecho_id = hd.id
    ) previa ON true
    WHERE hd.es_agregado = false
      AND td.codigo_snic IN ('0', '1', '2')
      AND hd.fecha_hecho >= NOW() - INTERVAL '90 days'
      AND COALESCE(previa.humana, false) = false
      AND (previa.fecha IS NULL OR notas.ultima AT TIME ZONE 'UTC' > previa.fecha)
    ORDER BY hd.fecha_hecho DESC, hd.id
    LIMIT ${limite} OFFSET 115
  `
}

/** Guarda la decisión. Devuelve false si mientras tanto lo revisó una persona. */
export async function aplicarDecision(
  prisma: PrismaClient,
  hechoId: string,
  url: string,
  decision: Decision
): Promise<boolean> {
  return prisma.$transaction(async tx => {
    const humana = await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM revisiones_pipeline
      WHERE hecho_id = ${hechoId} AND clasificacion_humana IS NOT NULL LIMIT 1
    `
    if (humana.length > 0) return false

    const etiqueta = decision.resultado === 'homicidio' ? decision.categoria : decision.resultado
    await tx.$executeRaw`
      INSERT INTO revisiones_pipeline
        (hecho_id, url_fuente, clasificacion_llm, confianza_llm, revisado_por, revisado_at, notas)
      VALUES (${hechoId}, ${url}, ${etiqueta}, ${decision.confianza}, 'automático', NOW(), ${decision.motivo})
    `

    if (decision.resultado === 'homicidio') {
      // requiere_revision también avisa de un posible caso repetido: si hay otro
      // en el mismo lugar y fecha, el aviso queda y el caso no se publica.
      await tx.$executeRaw`
        UPDATE hechos_delictivos hd SET
          confianza = 'VERIFICADO',
          femicidio = ${decision.categoria === 'femicidio' ? 'Si' : null},
          tipo_delito_id = (SELECT id FROM tipos_delito WHERE codigo_snic = '1' LIMIT 1),
          requiere_revision = hd.requiere_revision AND EXISTS (
            SELECT 1 FROM hechos_delictivos otro
            WHERE otro.id <> hd.id AND otro.es_agregado = false
              AND otro.ubicacion_id = hd.ubicacion_id
              AND otro.fecha_hecho BETWEEN hd.fecha_hecho - 3 AND hd.fecha_hecho + 3
          )
        WHERE hd.id = ${hechoId}
      `
    } else if (decision.resultado === 'tentativa') {
      await tx.$executeRaw`
        UPDATE hechos_delictivos SET
          confianza = 'PRELIMINAR',
          femicidio = NULL,
          tipo_delito_id = (SELECT id FROM tipos_delito WHERE codigo_snic = '2' LIMIT 1)
        WHERE id = ${hechoId}
      `
    } else if (decision.resultado === 'no_es_homicidio') {
      await tx.$executeRaw`
        UPDATE hechos_delictivos SET confianza = 'PRELIMINAR', femicidio = NULL WHERE id = ${hechoId}
      `
    }
    return true
  })
}

export async function clasificarCasos(
  prisma: PrismaClient,
  { dryRun, log, textos, maxCasos = 500, maxMinutos = 40 }: OpcionesMantenimiento,
  clasificar = clasificarCaso
): Promise<Record<Decision['resultado'] | 'sin_respuesta', number>> {
  const conteo = { homicidio: 0, tentativa: 0, no_es_homicidio: 0, en_duda: 0, sin_respuesta: 0 }
  const limite = Date.now() + maxMinutos * 60_000
  const conLimite = crearLimite(CASOS_A_LA_VEZ)
  let fallosSeguidos = 0
  let cortada = false

  const clasificarUno = async (caso: CasoPendiente) => {
    if (cortada) return
    if (Date.now() > limite) {
      cortada = true
      log('⏱️', 'Se terminó el tiempo para clasificar; sigue en la próxima corrida')
      return
    }
    const notas: NotaDelCaso[] = caso.notas.map(n => ({
      medio: n.medio,
      titulo: n.titulo,
      texto: textos?.get(n.url) ?? n.resumen ?? '',
    }))
    const { decision, lecturas, respondieron } = await clasificar(notas)

    // Un modelo que no contestó no es una duda sobre el caso: no se anota y se
    // reintenta en la próxima corrida.
    if (!respondieron) {
      conteo.sin_respuesta++
      if (++fallosSeguidos >= FALLOS_PARA_CORTAR && !cortada) {
        cortada = true
        log('⚠️', `${fallosSeguidos} casos seguidos sin las dos lecturas: se deja para la próxima corrida`)
      }
      return
    }
    fallosSeguidos = 0

    if (!dryRun && !(await aplicarDecision(prisma, caso.id, caso.notas[0].url, decision))) return
    conteo[decision.resultado]++
    const etiqueta = decision.resultado === 'homicidio' ? decision.categoria : decision.resultado
    log('🏷️', `${etiqueta} (${decision.confianza}%, ${decision.motivo}): ${notas[0].titulo.slice(0, 70)}`)
    if (dryRun) {
      log('🆔', `${caso.id} ${etiqueta} frenado=${caso.frenado}`)
      // En un ensayo se muestra en qué se apoyó cada lectura, para poder revisarla.
      for (const n of notas.slice(1)) log('  📰', `${n.medio}: ${n.titulo.slice(0, 120)}`)
      for (const l of lecturas) log('  💬', l ? `${l.categoria} | intencional: ${l.intencional} | mismo hecho: ${l.mismoHecho} | «${l.evidencia.slice(0, 250)}»` : 'sin lectura válida')
    }
  }

  const casos = await casosPendientes(prisma, maxCasos)
  await Promise.all(casos.map(caso => conLimite(() => clasificarUno(caso))))
  return conteo
}

/** Los dos pasos juntos. Un error acá no invalida la corrida: las notas ya se guardaron. */
export async function mantenerCasos(prisma: PrismaClient, opciones: OpcionesMantenimiento): Promise<void> {
  const { log } = opciones
  try {
    log('📍', `Casos reubicados: ${await reubicarCasos(prisma, opciones)}`)
  } catch (error) {
    log('⚠️', `No se pudieron reubicar los casos: ${String(error).slice(0, 200)}`)
  }
  try {
    log('🏷️', `Clasificación automática: ${JSON.stringify(await clasificarCasos(prisma, opciones))}`)
  } catch (error) {
    log('⚠️', `No se pudieron clasificar los casos: ${String(error).slice(0, 200)}`)
  }
}
