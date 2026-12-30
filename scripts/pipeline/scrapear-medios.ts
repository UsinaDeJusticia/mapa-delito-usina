/**
 * Pipeline de scraping de medios periodísticos.
 *
 * Flujo completo:
 * 0. Verifica que el proveedor LLM acepte requests (si no, sale con error en
 *    segundos en lugar de gastar la corrida entera)
 * 1. Lee la sección policial de cada medio con un pedido HTTP, varios a la vez.
 *    Los que no se pueden leer así pasan a agent-browser, de a uno
 * 2. El LLM identifica los links de homicidios en la lista de notas
 * 3. Se visita cada link y se extrae el texto de la nota
 * 4. El LLM extrae datos estructurados (openrouter.ts)
 * 5. Deduplicador determina si es hecho nuevo o cobertura existente
 * 6. API Georef normaliza ubicaciones
 * 7. Se inserta en Neon con confianza PRELIMINAR
 * 8. Al final, dos modelos clasifican los casos nuevos (mantenimiento.ts)
 *
 * Uso:
 *   npx tsx scripts/pipeline/scrapear-medios.ts
 *   npx tsx scripts/pipeline/scrapear-medios.ts --dry-run
 *   npx tsx scripts/pipeline/scrapear-medios.ts --medio=infobae
 *   npx tsx scripts/pipeline/scrapear-medios.ts --provincias="Santa Fe,Chaco" --incluir-nacionales \
 *       --foco="Rosario,Villa Gobernador Gálvez" --max-noticias=15
 *
 * Opciones de alcance: ver src/lib/pipeline/opciones-corrida.ts. Las corridas
 * que encola el panel /admin/pipeline las lanza el agente local
 * (scripts/pipeline/agente-local.ts) con estos mismos argumentos.
 *
 * Código de salida: 0 si la corrida es confiable (aunque no haya encontrado
 * nada), 1 si no lo es — proveedor LLM caído, corrida abortada, browser roto.
 * Antes salía siempre con 0, y del 7 al 24/9/2026 el workflow quedó en verde
 * 18 días seguidos sin una sola llamada exitosa al LLM.
 */

import './cargar-env'
import { MAX_TOKENS_LLM } from '../../src/lib/pipeline/limites-llm'
import { prisma } from '../../src/lib/mapa/queries'
import { extraerDatosNoticia } from '../../src/lib/mapa/openrouter'
import { deduplicar, clasificarCobertura, urlYaRegistrada, urlsRegistradas } from '../../src/lib/mapa/deduplicador'
import { esSucesoNuevo } from '../../src/lib/pipeline/tipo-nota'
import {
  crearClienteLLM,
  parametrosExtraLLM,
  perfilRespaldoDisponible,
  verificarProveedorLLM,
} from '../../src/lib/mapa/cliente-llm'
import { forzarPerfil, getConfigActiva } from '../../src/config/modelos-pipeline'
import {
  comandos,
  ejecutarBrowser,
  esRefValido,
  extraerRefDeSnapshot,
  mismaPagina,
  parsearContenidoExtraido,
  interpretarFechaPublicacion,
  resolverEjecutable,
  resolverHref,
  EjecutableNoEncontradoError,
} from '../../src/lib/pipeline/browser-cmd'
import {
  bajarPagina,
  comoSnapshot,
  enlacesDeSeccion,
  extraerNota,
  MINIMO_ENLACES,
} from '../../src/lib/pipeline/lectura-directa'
import { crearLimite, crearTurnos } from '../../src/lib/pipeline/paralelo'
import { esDestinoPermitido } from '../../src/lib/pipeline/url-segura'
import { MEDIOS, type MedioConfig } from '../../src/config/medios-pipeline'
import { obtenerContenidoLLM, formatearUso } from '../../src/lib/pipeline/llamada-llm'
import {
  parsearJsonLLM,
  validarLinksIdentificados,
} from '../../src/lib/pipeline/schemas-llm'
import { crearGeorreferenciador } from '../../src/lib/pipeline/georreferenciar'
import { mantenerCasos } from '../../src/lib/pipeline/mantenimiento'
import { describirErrorProveedor, saludLLM } from '../../src/lib/pipeline/salud-llm'
import {
  describirAlcance,
  normalizarTexto,
  parametrosDesdeArgumentos,
  seleccionarMedios,
} from '../../src/lib/pipeline/opciones-corrida'
import { fechaArgentina, fechaDelHecho, horaArgentina } from '../../src/lib/pipeline/fechas'
import {
  encolarCorrida,
  esOrigenValido,
  estadoFinal,
  finalizarCorrida,
  formatearEvento,
  latidoCorrida,
  tomarProgramadaParaRespaldo,
  type ContadoresCorrida,
  type OrigenCorrida,
  type ProgresoCorrida,
  type ResultadoMedio,
  type ResumenCorrida,
} from '../../src/lib/pipeline/corridas'

// ════════════════════════════════════════════
// CONFIGURACIÓN
// ════════════════════════════════════════════

/** Alcance, profundidad y modo de la corrida (argumentos + env vars históricas). */
const PARAMETROS = parametrosDesdeArgumentos(process.argv.slice(2))
const DRY_RUN = PARAMETROS.dryRun
/**
 * Noticias a visitar por medio. Antes se leía PIPELINE_MAX_NOTICIAS, se
 * mostraba en el log... y se ignoraba: el corte real era un `slice(0, 10)` fijo.
 */
const MAX_NOTICIAS = PARAMETROS.maxNoticias
const CONFIANZA_MINIMA = 75

/** Medios que se leen a la vez por HTTP. Dentro de cada uno, las notas van de a una. */
const MEDIOS_A_LA_VEZ = 8
/** Notas que se analizan a la vez con el LLM. */
const NOTAS_A_LA_VEZ = 8

/**
 * Override para medir con datos cuánto snapshot conviene mandar.
 *
 * El valor bueno para calidad de captura es 30000: un experimento medido
 * mostró El Día 1→7 noticias, Zona Oeste 2→6, Infobae 1→10 al subir de 3000 a
 * 30000. Pero 30000 en producción hoy es inaceptable en costo: la corrida del
 * 22/8 (66 medios, 79 min) ya mostraba 44% de extracciones tiradas por URL
 * duplicada y 37 timeouts de browser, y subir el snapshot llevaría la corrida
 * diaria a ~4-5 horas (ver plan bright-rolling-raccoon.md, Etapa 1).
 *
 * Por eso el default baja a 3000 hasta que el descubrimiento migre a feeds
 * RSS/sitemap (Etapa 4 del plan), momento en el que el LLM deja de tener que
 * "ver" el snapshot completo para encontrar links. El override por env var se
 * mantiene: es lo que permite seguir midiendo `--medio=X` con distintos
 * tamaños desde workflow_dispatch sin editar código entre corridas. El
 * workflow y el agente local usan 10000.
 */
const SNAPSHOT_MAX_CHARS = Number(process.env.PIPELINE_SNAPSHOT_MAX_CHARS) || 3000

/**
 * Si la corrida la lanzó el agente local, el agente es dueño de su fila en
 * corridas_pipeline (latido, log, estado final): el script solo emite eventos.
 * Si corre sola (Actions, línea de comandos), se registra ella misma.
 */
const CORRIDA_ID_EXTERNA = process.env.PIPELINE_CORRIDA_ID?.trim() || null
const ORIGEN: OrigenCorrida = esOrigenValido(process.env.PIPELINE_ORIGEN)
  ? process.env.PIPELINE_ORIGEN
  : 'cli'
/**
 * Modo respaldo de GitHub Actions: corre solo si la corrida programada del día
 * no la hizo ya el agente local. Ver tomarProgramadaParaRespaldo().
 */
const SOLO_SI_NO_CORRIO_HOY = process.argv.includes('--solo-si-no-corrio-hoy')

/**
 * Sesión propia de agent-browser por corrida: una corrida manual al mismo
 * tiempo que el agente, o cualquier otro uso de agent-browser en la misma
 * computadora, no comparten pestañas con esta.
 */
process.env.AGENT_BROWSER_SESSION ||= `usina-pipeline-${process.pid}`

/**
 * Métricas por fase de la corrida, acumuladas a lo largo de todo el
 * pipeline y volcadas al resumen final.
 *
 * Sin esto no se puede comparar contra la línea de base: el diagnóstico del
 * 22/8 (79 min, 66 medios) se armó reconstruyendo tiempos a mano a partir del
 * espaciado de timestamps en los logs. Con estos acumuladores, la próxima
 * corrida deja el desglose ya calculado.
 */
const metricas = {
  tiempoBrowserMs: 0,
  tiempoIdentificacionLLMMs: 0,
  tiempoExtraccionLLMMs: 0,
  tiempoDedupMs: 0,
  llamadasLLM: {
    identificacion: 0,
    extraccion: 0,
  },
}

const contadores: ContadoresCorrida = {
  noticiasScrapeadas: 0,
  hechosExtraidos: 0,
  hechosNuevos: 0,
  coberturasVinculadas: 0,
  duplicados: 0,
  descartados: 0,
}

const progreso: ProgresoCorrida = {
  totalMedios: 0,
  medioIndice: 0,
  medio: null,
  fase: 'preparando',
  contadores,
}

// ════════════════════════════════════════════
// TIPOS
// ════════════════════════════════════════════

interface NoticiaScrapeada {
  titulo: string
  texto: string
  url: string
  medio: string
  medioTipo: 'provincial' | 'nacional'
  provinciaOrigen?: string
  /** De los metadatos de la nota; null si no tenía o no era confiable. */
  fechaPublicacion: Date | null
}

// ════════════════════════════════════════════
// UTILIDADES
// ════════════════════════════════════════════

function log(emoji: string, msg: string, data?: unknown) {
  console.log(`${emoji} [${horaArgentina()}] ${msg}`)
  if (data) console.log('   ', JSON.stringify(data, null, 2))
}

const dormir = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

/**
 * Evento para el agente local (barra de progreso del panel). Solo se emite
 * cuando hay un agente escuchando: en los logs de Actions sería ruido.
 */
function emitirProgreso(cambios: Partial<Omit<ProgresoCorrida, 'contadores'>> = {}) {
  Object.assign(progreso, cambios)
  if (CORRIDA_ID_EXTERNA) console.log(formatearEvento({ tipo: 'progreso', progreso }))
}

/** Si el último comando de ab() anduvo. Para los pasos donde seguir a ciegas rompe algo. */
let ultimoAbOk = true
let ultimoAbError = ''

/**
 * Ejecuta agent-browser con argumentos separados y sin shell.
 *
 * Reemplaza al viejo `agentCmd(string)`, que concatenaba el comando y lo pasaba
 * a `execSync`: un `ref` elegido por el LLM a partir del snapshot de un sitio de
 * terceros llegaba a un shell con el entorno completo del proceso. Ahora los
 * comandos se construyen como arrays validados en src/lib/pipeline/browser-cmd.ts
 * y el subproceso recibe un entorno mínimo, sin credenciales.
 *
 * Devuelve stdout o cadena vacía si falló, para no cambiar el manejo de errores
 * de los llamadores; `ultimoAbOk` dice si el comando anduvo.
 *
 * Todas las operaciones de browser del pipeline pasan por acá, así que es el
 * único punto donde hay que medir para tener el tiempo de fase "browser"
 * completo (navegación, snapshots, clicks, waits, getUrl/getTexto...).
 */
function ab(args: readonly string[], timeoutMs: number = 30000): string {
  const inicio = Date.now()
  const r = ejecutarBrowser(args, { timeoutMs })
  metricas.tiempoBrowserMs += Date.now() - inicio
  ultimoAbOk = r.ok
  ultimoAbError = r.ok ? '' : (r.error ?? 'error desconocido')
  if (!r.ok && r.error) {
    log('⚠️', `agent-browser ${args[0]}: ${r.error.slice(0, 150)}`)
  }
  return r.salida
}

/**
 * Prompt de identificación de links.
 *
 * Es una función porque dos partes dependen de la corrida: cuántos resultados
 * se piden (la profundidad elegida) y, en una corrida enfocada desde el panel,
 * qué zonas priorizar. Dentro de una misma corrida el texto no cambia, así que
 * el caché de prompts del proveedor lo sigue aprovechando.
 */
function promptIdentificacion(maxResultados: number, foco: readonly string[]): string {
  const bloqueFoco = foco.length > 0
    ? `
PRIORIDAD GEOGRÁFICA DE ESTA CORRIDA:
El equipo está siguiendo de cerca estas zonas: ${foco.join(', ')}.
Listá PRIMERO las noticias que ocurran en esas zonas. Si queda lugar, incluí también las demás que cumplan los criterios.
`
    : ''

  return `Sos un analista experto en seguridad y noticias policiales de Argentina. Tu tarea es revisar un snapshot de un sitio web e identificar ÚNICAMENTE los enlaces (links) que correspondan a noticias de crímenes o hechos policiales donde haya una o más personas muertas por causas violentas o dudosas.

El periodismo argentino usa un lenguaje muy variado para referirse a muertes:
- Directo: "mataron", "asesinaron", "homicidio", "femicidio", "hallaron el cuerpo".
- Indirecto: "perdió la vida", "falleció tras el ataque", "no sobrevivió a las heridas", "fue encontrado sin vida", "trágico desenlace", "ajuste de cuentas", "baleado y muerto", "víctima fatal".
- Regional: "lo ultimaron", "lo ejecutaron", "cayó acribillado", "gatillo fácil con resultado muerte".

CRITERIOS DE INCLUSIÓN (Debe haber muerte confirmada o altamente probable):
- Homicidios, femicidios, transfemicidios, infanticidios.
- Ajustes de cuentas, linchamientos, tiroteos/balaceras con fallecidos.
- Cuerpos hallados con signos de violencia o en circunstancias dudosas.
- Muertes por violencia institucional (gatillo fácil).
- Accidentes de tránsito O incidentes viales SOLO si el título/enlace expresa explícitamente que hay víctimas fatales.

CRITERIOS DE EXCLUSIÓN ESTRICTA (Ignorar por completo):
- Robos, asaltos, secuestros, persecuciones o heridos graves SIN muerte confirmada.
- Detenciones, juicios, condenas, allanamientos o narcotráfico sin cadáveres.
- Suicidios (salvo que el contexto inicial sugiera dudas u homicidio oculto).
- Accidentes domésticos, incendios accidentales o muertes naturales.
- Todo lo ajeno a policiales (política, economía, deportes, espectáculos).
${bloqueFoco}
FORMATO DE SALIDA (ESTRICTO):
Respondé EXCLUSIVAMENTE con un JSON array válido.
NUNCA envuelvas la respuesta en bloques de código Markdown (no uses las tres comillas invertidas ni la palabra "json").
NUNCA agregues texto de introducción, saludos, notas aclaratorias ni texto de cierre. La respuesta debe empezar con [ y terminar con ].

Si no encontrás noticias que cumplan los criterios, devolvé exactamente un array vacío: []

Formato requerido:
[
  {"ref": "e42", "titulo": "Texto del link o titular exacto"}
]

SOBRE EL CAMPO "ref" (crítico):
- Es el identificador que el snapshot muestra junto a cada enlace, con la forma "e" seguida de números: e7, e42, e310.
- Copialo TEXTUAL del snapshot. No lo inventes, no lo renumeres, no lo completes.
- NUNCA pongas una URL, una ruta, un titular ni ningún otro texto en "ref".
- Si un enlace te interesa pero no ves su ref en el snapshot, omitilo: una entrada con un ref que no aparezca textual en el snapshot se descarta y la noticia se pierde.

Máximo ${maxResultados} resultados, ordenados de más a menos relevante.`
}

/**
 * Usa IA para identificar qué refs del snapshot son links a noticias
 * policiales/de seguridad.
 *
 * Esto reemplaza el parseo por regex y funciona en CUALQUIER sitio
 * sin configuración específica.
 *
 * Devuelve también el motivo cuando el medio se pierde por un problema (sin
 * respuesta del modelo, todo descartado): va al resumen de la corrida para
 * que "no había homicidios" y "no se pudo leer" no se confundan.
 */
async function identificarNoticiasConIA(
  snapshot: string,
  medio: string,
  maxCaracteres = SNAPSHOT_MAX_CHARS
): Promise<{ links: Array<{ ref: string; titulo: string }>; problema?: string }> {

  const { cliente, config } = crearClienteLLM('Mapa del Delito - Identificador')
  const modelo = config.modelo

  try {
    const resultado = await obtenerContenidoLLM({
      etiqueta: `identificación en ${medio}`,
      registrarUso: d => {
        const linea = formatearUso(d, `identificación en ${medio}`)
        if (linea) log('📊', linea)
      },
      // Tiene que ser un array JSON. Si vino cortado, reintentar.
      aceptar: contenido => {
        const p = parsearJsonLLM(contenido)
        return p.ok && Array.isArray(p.valor)
      },
      ejecutar: () => cliente.chat.completions.create({
        model: modelo,
        messages: [
          { role: 'system', content: promptIdentificacion(MAX_NOTICIAS, PARAMETROS.foco) },
          {
            role: 'user',
            // Los refs SOLO existen dentro del snapshot, así que el modelo no
            // puede nombrar ningún enlace que caiga después del corte: con
            // 3000 chars de una portada se veía el logo, el menú y las
            // primeras notas. Un snapshot cortado a la mitad de un ref es
            // justo la situación en la que el modelo improvisa un ref inválido.
            // No bajarlo sin medir los prompt_tokens reales que quedan en los logs.
            content: `Snapshot del sitio ${medio}:\n\n${snapshot.slice(0, maxCaracteres)}`,
          },
        ],
        temperature: 0.1,
        max_tokens: MAX_TOKENS_LLM.identificacion,
        ...(parametrosExtraLLM(config) as object),
      }),
    })

    // ANTES esto era `content?.trim() || '[]'`: una respuesta vacía del modelo
    // se convertía en silencio en "este medio no tiene noticias", sin un solo
    // log. Un medio entero se perdía sin dejar rastro, y en los logs quedaba
    // indistinguible de "revisé y no había homicidios".
    if (!resultado.ok) {
      log('⚠️', `Identificación en ${medio}: SIN RESPUESTA USABLE tras ${resultado.intentos} intentos (${resultado.motivo}) — NO es lo mismo que "no hay noticias"`)
      return { links: [], problema: `sin respuesta usable del LLM (${resultado.motivo.slice(0, 160)})` }
    }

    const parseado = parsearJsonLLM(resultado.contenido)
    if (!parseado.ok) {
      log('⚠️', `Identificación en ${medio}: respuesta no parseable — ${parseado.errores.join('; ')}`)
      return { links: [], problema: 'respuesta del LLM no parseable' }
    }

    // Valida cada entrada y descarta las que no cumplen, en lugar de aceptar el
    // array crudo. Antes un ref con metacaracteres pasaba directo al comando.
    const { links, descartados } = validarLinksIdentificados(parseado.valor, MAX_NOTICIAS)
    if (descartados.length > 0) {
      // Se distingue "descarté algunas" de "descarté TODAS": lo segundo es un
      // medio entero perdido. Fue exactamente el caso de El Independiente La
      // Rioja: 10 identificadas, 10 descartadas, cero rastro.
      if (links.length === 0) {
        log('🚨', `Identificación en ${medio}: SE DESCARTARON LAS ${descartados.length} ENTRADAS — el medio se pierde completo, NO es lo mismo que "no hay noticias"`)
        for (const d of descartados.slice(0, 5)) log('  ', d)
        return { links, problema: `se descartaron las ${descartados.length} entradas del LLM` }
      }
      log('⚠️', `Identificación en ${medio}: ${descartados.length} entrada(s) descartada(s) de ${descartados.length + links.length}`)
      for (const d of descartados.slice(0, 5)) log('  ', d)
    }
    return { links }

  } catch (error) {
    const err = error as { message?: string; status?: number }
    log('⚠️', `Error en identificación IA (${medio}): ${err.status ?? ''} ${err.message ?? String(error)}`)
    return { links: [], problema: `error en la identificación: ${err.message ?? String(error)}` }
  }
}

/**
 * Pre-warm del daemon de agent-browser.
 * La primera ejecución levanta Chromium y puede tardar 30-60 segundos.
 * Haciendo open about:blank primero, las navegaciones reales son rápidas.
 */
function prewarmDaemon(): boolean {
  log('🔥', 'Pre-warming agent-browser daemon...')
  const result = ab(comandos.abrirEnBlanco(), 90000) // 90s para cold-start
  if (result === '') {
    // Puede devolver vacío pero funcionar igual, verificar con get url
    const url = ab(comandos.getUrl(), 5000)
    if (!url) {
      log('❌', 'No se pudo iniciar agent-browser')
      return false
    }
  }
  log('✅', 'Daemon listo')
  return true
}

/** Cierra la pestaña de detalle y vuelve al listado. */
async function volverAlListado() {
  ab(comandos.cerrarTab())
  await dormir(300)
  ab(comandos.tab(0))
}

interface MedioLeido {
  noticias: NoticiaScrapeada[]
  duplicadasTempranas: number
  resultado: ResultadoMedio
}

const tipoDeMedio = (medio: MedioConfig) =>
  medio.tipo ?? (medio.provincia && medio.provincia !== 'Nacional' ? 'provincial' : 'nacional')

/**
 * Lee un medio con pedidos HTTP, sin navegador. Devuelve null si la página no
 * se deja leer así: ese medio queda para la segunda vuelta, con navegador.
 */
async function leerMedioDirecto(medio: MedioConfig): Promise<MedioLeido | null> {
  const resultado: ResultadoMedio = { medio: medio.nombre, identificadas: 0, extraidas: 0 }
  const noticias: NoticiaScrapeada[] = []
  try {
    const seccion = await bajarPagina(medio.urlPoliciales || medio.url || '')
    const todos = enlacesDeSeccion(seccion)
    if (todos.length < MINIMO_ENLACES) {
      log('🌐', `${medio.nombre}: ${todos.length} enlaces por lectura directa, se deja para el navegador`)
      return null
    }
    // Lo ya registrado se saca antes de preguntarle al modelo.
    const registradas = await urlsRegistradas(todos.map(e => e.url))
    let duplicadasTempranas = registradas.size
    const enlaces = todos.filter(e => !registradas.has(e.url))
    if (enlaces.length === 0) return { noticias, duplicadasTempranas, resultado }

    const inicioIdentificacion = Date.now()
    // Sin recorte: la lista ya viene limpia y con un máximo de enlaces.
    const { links, problema } = await identificarNoticiasConIA(comoSnapshot(enlaces), medio.nombre, Infinity)
    metricas.tiempoIdentificacionLLMMs += Date.now() - inicioIdentificacion
    metricas.llamadasLLM.identificacion++
    if (problema) resultado.problema = problema

    const elegidos = [...new Set(links.map(l => enlaces[Number(l.ref.slice(1)) - 1]).filter(e => e !== undefined))]
    resultado.identificadas = elegidos.length

    let sinTexto = 0
    for (const enlace of elegidos) {
      try {
        const pagina = await bajarPagina(enlace.url)
        const nota = extraerNota(pagina)
        if (nota.texto.length <= 80) {
          sinTexto++
        } else if (pagina.url !== enlace.url && await urlYaRegistrada(pagina.url)) {
          duplicadasTempranas++
        } else {
          noticias.push({
            titulo: nota.titulo || enlace.titulo,
            texto: nota.texto,
            url: pagina.url,
            medio: medio.nombre,
            medioTipo: tipoDeMedio(medio),
            provinciaOrigen: medio.provincia,
            fechaPublicacion: interpretarFechaPublicacion(nota.publicada),
          })
        }
      } catch (error) {
        sinTexto++
        log('⚠️', `${medio.nombre}: no se pudo leer una nota (${String(error).slice(0, 80)}) — ${enlace.url.slice(0, 100)}`)
      }
      await dormir(1000) // cortesía con el sitio del medio
    }
    if (elegidos.length > 0 && sinTexto === elegidos.length) {
      log('🌐', `${medio.nombre}: ninguna nota se pudo leer directo, se deja para el navegador`)
      return null
    }
    log('📊', `${medio.nombre}: ${todos.length} enlaces, ${elegidos.length} identificadas, ${noticias.length} leídas`)
    return { noticias, duplicadasTempranas, resultado }
  } catch (error) {
    log('🌐', `${medio.nombre}: lectura directa no disponible (${String(error).slice(0, 80)}), se deja para el navegador`)
    return null
  }
}

/**
 * Scrapea un medio usando el Tab Isolation Pattern.
 *
 * Es la segunda vuelta: solo los medios que leerMedioDirecto() no pudo leer.
 *
 * Flujo (basado en issue #853 de agent-browser):
 * 1. Navegar a la sección policial en tab 0
 * 2. Snapshot -i para obtener refs de links
 * 3. Para cada link:
 *    - leer su href: si ya está en la base o apunta a un destino prohibido,
 *      se descarta SIN navegar
 *    - click @ref --new-tab (abre en tab nueva) y tab 1
 *    - Extraer título y texto del artículo en una sola llamada
 *    - tab close y tab 0 (volver al listado, refs intactos)
 */
async function scrapearMedio(
  medio: MedioConfig
): Promise<MedioLeido> {
  const urlTarget = medio.urlPoliciales || medio.url || ''
  log('📰', `Scrapeando ${medio.nombre} (${urlTarget})`)
  const noticias: NoticiaScrapeada[] = []
  const resultado: ResultadoMedio = { medio: medio.nombre, identificadas: 0, extraidas: 0 }
  let duplicadasTempranas = 0

  try {
    // 1. Navegar a la sección policial
    ab(comandos.abrir(urlTarget), 30000)
    if (!ultimoAbOk) {
      const errorApertura = ultimoAbError
      // Un `open` que falla deja la página de error de Chrome, y su snapshot
      // NO viene vacío: sin este chequeo el medio caído se contaba como "sin
      // noticias" y la corrida no se enteraba de que el browser no llegaba a
      // ningún lado. Si igual cargó algo (un timeout con la página a medias),
      // se sigue.
      const donde = ab(comandos.getUrl(), 5000)
      if (!donde || donde.startsWith('chrome-error://') || donde === 'about:blank') {
        const motivo = errorApertura.replace(/\s+/g, ' ').trim().slice(0, 120) || 'error de navegación'
        log('⚠️', `No se pudo abrir ${medio.nombre}: ${motivo}`)
        resultado.problema = `no se pudo abrir la sección (${motivo})`
        return { noticias, duplicadasTempranas, resultado }
      }
    }
    ab(comandos.esperarCarga(), 20000)

    // 2. Snapshot interactivo para obtener refs de links
    const snapshot = ab(comandos.snapshotInteractivo(), 15000)

    if (!snapshot) {
      log('⚠️', `No se pudo obtener snapshot de ${medio.nombre}`)
      resultado.problema = 'no se pudo abrir la sección (sin snapshot)'
      return { noticias, duplicadasTempranas, resultado }
    }

    // Una página de bloqueo también da snapshot: si no se distingue, el medio
    // figura como "sin noticias" y nadie se entera de que dejó de leerse.
    const titulares = snapshot.match(/link "[^"]{25,}"/g)?.length ?? 0
    if (titulares < MINIMO_ENLACES) {
      resultado.problema = `no se pudo abrir la sección (${titulares} titulares: bloqueo o página vacía)`
      log('⚠️', `${medio.nombre}: ${resultado.problema}`)
      return { noticias, duplicadasTempranas, resultado }
    }

    // La URL real del listado (después de redirecciones), para resolver hrefs
    // relativos y para reconocer si un click nos dejó en la misma página.
    const urlListado = ab(comandos.getUrl(), 5000) || urlTarget

    // 3. Identificar noticias policiales con IA (funciona en cualquier sitio)
    log('🤖', `Identificando noticias policiales con IA en ${medio.nombre}...`)
    emitirProgreso({ fase: 'identificando' })
    const inicioIdentificacion = Date.now()
    const identificacion = await identificarNoticiasConIA(snapshot, medio.nombre)
    metricas.tiempoIdentificacionLLMMs += Date.now() - inicioIdentificacion
    metricas.llamadasLLM.identificacion++

    const linksNoticias = identificacion.links
    resultado.identificadas = linksNoticias.length
    if (identificacion.problema) resultado.problema = identificacion.problema

    log('🔗', `${linksNoticias.length} noticias policiales identificadas en ${medio.nombre}`)

    if (linksNoticias.length === 0) {
      if (!identificacion.problema) log('⚠️', `No se encontraron noticias policiales en ${medio.nombre}`)
      return { noticias, duplicadasTempranas, resultado }
    }

    // 4. Visitar cada noticia con Tab Isolation Pattern
    emitirProgreso({ fase: 'navegando' })
    for (const link of linksNoticias.slice(0, MAX_NOTICIAS)) {
      try {
        // Re-snapshot y buscar ref fresco por título. extraerRefDeSnapshot usa
        // una regex fija y valida el formato; no compila el título del LLM.
        const freshSnapshot = ab(comandos.snapshotInteractivo(), 10000)
        const refFresco = extraerRefDeSnapshot(freshSnapshot, link.titulo)

        // Si no se encontró en el snapshot fresco se cae al ref que devolvió el
        // LLM, pero solo si cumple ^e[0-9]+$. Un ref con metacaracteres se
        // descarta: antes llegaba concatenado a un shell.
        const currentRef = refFresco ?? (esRefValido(link.ref) ? link.ref : null)

        if (!currentRef) {
          log('⏭️', `Ref inválido o no encontrado, se descarta: ${link.titulo.slice(0, 50)}`)
          continue
        }

        // ¿Adónde apunta el link? Se pregunta ANTES del click: si el destino
        // está prohibido o ya está en la base, no hace falta navegar. En la
        // corrida del 6/9, 17 de 44 links eran notas ya registradas; antes
        // cada una costaba abrirla para recién ahí descubrirlo.
        const destino = resolverHref(ab(comandos.getHref(currentRef), 5000), urlListado)
        if (destino) {
          if (!esDestinoPermitido(destino)) {
            log('🛑', `Link a destino no permitido, no se abre: ${destino.slice(0, 120)}`)
            continue
          }
          if (await urlYaRegistrada(destino)) {
            log('⏭️', `URL ya procesada (sin abrirla): ${destino.slice(0, 80)}`)
            duplicadasTempranas++
            continue
          }
        }

        // Abrir en tab nueva (tab 0 queda intacta) y pasar a la tab 1.
        ab(comandos.clickNuevaTab(currentRef))
        await dormir(1000)
        ab(comandos.tab(1))
        if (!ultimoAbOk) {
          // Algunas pestañas tardan en crearse: un segundo intento.
          await dormir(2000)
          ab(comandos.tab(1))
        }
        if (!ultimoAbOk) {
          // Si la nota no se abrió en otra pestaña, seguir leería la PORTADA
          // como si fuera la nota — y después cerraría el listado (la tab 0).
          log('⏭️', `La nota no se abrió en otra pestaña, se descarta: ${link.titulo.slice(0, 50)}`)
          const actual = ab(comandos.getUrl(), 5000)
          if (actual && !mismaPagina(actual, urlListado)) {
            // El click navegó la propia tab 0: se vuelve al listado.
            ab(comandos.abrir(urlTarget), 30000)
            ab(comandos.esperarCarga(), 20000)
          }
          continue
        }
        ab(comandos.esperarCarga(), 5000)

        // Obtener URL del artículo
        const urlArticulo = ab(comandos.getUrl())

        if (!urlArticulo || mismaPagina(urlArticulo, urlListado)) {
          log('⏭️', `El click no llevó a una nota distinta del listado: ${link.titulo.slice(0, 50)}`)
          await volverAlListado()
          continue
        }

        // ¿Dónde aterrizamos realmente?
        //
        // El href ya se validó, pero un redirect o un link manejado por JS
        // puede llevar a otro lado: cualquiera que consiga poner un <a href>
        // en esa portada —una nota patrocinada, un widget de terceros
        // comprometido— elige a qué se conecta el browser. El destino
        // clásico es 169.254.169.254, el endpoint de metadatos de la nube.
        //
        // Se comprueba ACÁ, antes de extraer el texto, porque lo que se
        // extrae termina en el prompt del modelo y en la base.
        if (!esDestinoPermitido(urlArticulo)) {
          log('🛑', `Destino no permitido tras el click, se descarta: ${urlArticulo.slice(0, 120)}`)
          ab(comandos.cerrarTab())
          ab(comandos.tab(0))
          continue
        }

        // ¿Ya está esta URL en la base? (la del destino final: el href podía
        // ser una redirección). En producción el 44% de las extracciones
        // terminaban descartadas por "URL ya procesada": se pagaba texto + LLM
        // completo para descubrir al final algo que ya sabíamos.
        if (await urlYaRegistrada(urlArticulo)) {
          log('⏭️', `URL ya procesada (se evita extracción): ${urlArticulo.slice(0, 60)}`)
          duplicadasTempranas++
          ab(comandos.cerrarTab())
          ab(comandos.tab(0))
          continue
        }

        // Título y texto en una sola llamada (antes: hasta 14 `get text`).
        const contenido = parsearContenidoExtraido(ab(comandos.extraerContenido(), 10000))
        const titulo = contenido.titulo || ab(comandos.getTitulo()) || link.titulo
        let texto = contenido.texto

        // Fallback: snapshot compacto de main
        if (!texto || texto.length < 100) {
          const snapMain = ab(comandos.snapshotSelector('main'), 5000)
          if (snapMain && snapMain.length > 100) {
            texto = snapMain.slice(0, 8000)
          }
        }

        // Cerrar tab de detalle, volver a tab 0
        await volverAlListado()

        if (titulo && texto && texto.length > 80) {
          noticias.push({
            titulo: titulo.trim(),
            // 8000 para dejar margen sobre los 6000 que openrouter.ts manda
            // al modelo. Antes eran 5000 acá y 3000 allá: se guardaban 2000
            // chars que nunca llegaban a leerse.
            texto: texto.trim().slice(0, 8000),
            url: urlArticulo,
            medio: medio.nombre,
            medioTipo: tipoDeMedio(medio),
            provinciaOrigen: medio.provincia,
            fechaPublicacion: interpretarFechaPublicacion(contenido.publicada),
          })
          log('✅', `  ${titulo.slice(0, 60)}...`)
        } else {
          log('⏭️', `  Texto insuficiente: ${link.titulo.slice(0, 40)}`)
        }

      } catch (error) {
        log('⚠️', `Error en noticia: ${String(error).slice(0, 100)}`)
        // Intentar recuperar: cerrar tabs extras y volver a tab 0
        try {
          ab(comandos.cerrarTab())
          ab(comandos.tab(0))
        } catch (_e2) { /* ignorar */ }
      }

      // Rate limiting entre noticias: cortesía con el sitio del medio.
      await dormir(2000)
    }

    log('📊', `${medio.nombre}: ${noticias.length} noticias extraídas`)
    return { noticias, duplicadasTempranas, resultado }

  } catch (error) {
    log('❌', `Error general en ${medio.nombre}: ${String(error).slice(0, 150)}`)
    resultado.problema = `error general: ${String(error).slice(0, 150)}`
  }

  return { noticias, duplicadasTempranas, resultado }
}

// ════════════════════════════════════════════
// GEORREFERENCIACIÓN
// ════════════════════════════════════════════

/** Compartido por toda la corrida: guarda las respuestas de Georef. */
const georreferenciar = crearGeorreferenciador()

// ════════════════════════════════════════════
// PROCESAMIENTO DE UNA NOTICIA
// ════════════════════════════════════════════

/** Texto completo de las notas de hoy: el clasificador lo lee al final; la base guarda solo el resumen. */
const textosDeLaCorrida = new Map<string, string>()

interface ContextoInsercion {
  fuenteId: string
  tipoPorCodigo: Map<string, { id: string }>
}

type DatosExtraidos = Awaited<ReturnType<typeof extraerDatosNoticia>>

/** Las notas de una misma provincia se comparan con la base y se guardan de a una. */
const porTurno = crearTurnos()

async function procesarNoticia(noticia: NoticiaScrapeada, ctx: ContextoInsercion): Promise<void> {

  textosDeLaCorrida.set(noticia.url, noticia.texto)

  // ── Extracción IA ──
  log('🤖', `Extrayendo datos de: ${noticia.titulo.slice(0, 60)}...`)
  const inicioExtraccion = Date.now()
  const datos = await extraerDatosNoticia(noticia.texto, noticia.url)
  metricas.tiempoExtraccionLLMMs += Date.now() - inicioExtraccion
  metricas.llamadasLLM.extraccion++

  if (!datos.esHechoDelictivo) {
    log('⏭️', `No es hecho delictivo: "${noticia.titulo.slice(0, 60)}" — ${noticia.url}`)
    contadores.descartados++
    return
  }

  if (datos.confianzaExtraccion < CONFIANZA_MINIMA) {
    log('⏭️', `Confianza baja (${datos.confianzaExtraccion}%): "${noticia.titulo.slice(0, 60)}" — ${noticia.url}`)
    contadores.descartados++
    return
  }

  if (datos.codigoSnicEstimado !== null &&
      ![0, 1, 2, 3, 4].includes(datos.codigoSnicEstimado)) {
    log('⏭️', `Código SNIC inválido para homicidios: ${datos.codigoSnicEstimado} — "${noticia.titulo.slice(0, 60)}" — ${noticia.url}`)
    contadores.descartados++
    return
  }

  contadores.hechosExtraidos++
  const provincia = datos.ubicacion.provincia
  await porTurno(provincia ? normalizarTexto(provincia) : null, () => registrarHecho(noticia, datos, ctx))
}

/** Compara la nota con los casos ya cargados y la guarda. Siempre dentro de porTurno(). */
async function registrarHecho(noticia: NoticiaScrapeada, datos: DatosExtraidos, ctx: ContextoInsercion): Promise<void> {
  const { tipoPorCodigo } = ctx

  // ── Deduplicación inteligente ──
  // Se mide el tiempo de la fase completa, no una llamada LLM garantizada:
  // deduplicar() solo consulta al modelo cuando el caso es ambiguo (ver el
  // comentario en deduplicador.ts), así que no se suma a llamadasLLM.
  const inicioDedup = Date.now()
  const dedup = await deduplicar({
    tipoHecho: datos.tipoHecho || '',
    // != null y no la verdad del valor: el código SNIC 0 es válido y falsy.
    codigoSnicEstimado: datos.codigoSnicEstimado != null ? String(datos.codigoSnicEstimado) : '',
    ubicacion: datos.ubicacion,
    fecha: datos.fecha,
    titulo: noticia.titulo,
    resumen: datos.descripcionBreve,
    medio: noticia.medio,
    medioTipo: noticia.medioTipo,
    url: noticia.url,
    nombreVictima: datos.nombreVictima,
  })
  metricas.tiempoDedupMs += Date.now() - inicioDedup

  if (dedup.urlDuplicada) {
    log('⏭️', `URL ya procesada: ${noticia.url.slice(0, 50)}`)
    contadores.duplicados++
    return
  }

  // ── Juicios, aniversarios y opinión ──
  // Una nota que no describe un suceso solo puede sumar cobertura a un hecho
  // que ya está en la base. Si no encontró ninguno, no se crea: el crimen
  // de un juicio o de un aniversario no es un caso nuevo para el mapa.
  if (!esSucesoNuevo(datos.tipoNota ?? null, noticia.titulo, datos.descripcionBreve) && dedup.esNuevo) {
    log('📚', `Nota de seguimiento sin hecho previo, no se crea: "${noticia.titulo.slice(0, 60)}" — ${noticia.url}`)
    contadores.descartados++
    return
  }

  // ── Georreferenciación ──
  const provinciaParaGeoref = datos.ubicacion.provincia || noticia.provinciaOrigen || null
  const geo = await georreferenciar(provinciaParaGeoref, datos.ubicacion.ciudad)

  if (!geo) {
    log('⚠️', `No se pudo georreferenciar (${provinciaParaGeoref}): "${noticia.titulo.slice(0, 60)}" — ${noticia.url}`)
    contadores.descartados++
    return
  }

  // Mapear tipo de delito — sin default, el LLM debe asignar código
  // != null, NO la verdad del valor. El código SNIC 0 ("muerte violenta en
  // investigación") es válido y es falsy en JS, así que con `? :` el lookup
  // nunca corría y la noticia se descartaba.
  const tipoDelito = datos.codigoSnicEstimado != null
    ? tipoPorCodigo.get(String(datos.codigoSnicEstimado))
    : null

  if (!tipoDelito) {
    log('⚠️', `Código SNIC ${datos.codigoSnicEstimado ?? 'null'} no mapeado: "${noticia.titulo.slice(0, 60)}" — ${noticia.url}`)
    contadores.descartados++
    return
  }

  // Fecha del hecho en hora argentina: con `new Date('2026-01-01')` corriendo
  // en una PC de Argentina el hecho quedaba en diciembre del año anterior.
  const { fecha: fechaHecho, anio, mes } = fechaDelHecho(datos.fecha)

  // ── DRY RUN: solo mostrar ──
  if (DRY_RUN) {
    log('🔍', `[DRY RUN] ${dedup.esNuevo ? 'NUEVO' : 'COBERTURA'}: ${datos.tipoHecho} | SNIC:${datos.codigoSnicEstimado} | ${provinciaParaGeoref} | confianza:${datos.confianzaExtraccion}% | revision:${(datos.requiereRevision || dedup.requiereRevision) ? '⚠️ SI' : 'no'} | ${noticia.url}`)
    if (dedup.esNuevo) contadores.hechosNuevos++
    else contadores.coberturasVinculadas++
    return
  }

  // ── INSERCIÓN REAL ──
  if (dedup.esNuevo) {
    // CASO A: Hecho nuevo → HechoDelictivo + primera CoberturaMediatica
    log('🆕', `Hecho NUEVO (${dedup.confianza}%): ${noticia.titulo.slice(0, 50)}`)

    // Etiqueta de la ubicación: el nombre oficial del lugar si Georef lo encontró;
    // si no, la localidad que dio la nota (las coordenadas son las de la
    // provincia, y fuente_ubicacion lo dice).
    const etiqueta = geo.lugar ?? datos.ubicacion.ciudad ?? null

    // Buscar o crear ubicación. La etiqueta entra en la búsqueda: antes se
    // buscaba solo por coordenadas, y como toda nota sin departamento cae en
    // el centroide de su provincia, la segunda nota de "Quilmes" reusaba la
    // ubicación creada por la primera de "La Matanza" y quedaba con ese nombre.
    let ubicacion = await prisma.ubicacion.findFirst({
      where: {
        provinciaId: geo.provinciaId,
        latitud: geo.latitud,
        longitud: geo.longitud,
        departamento: etiqueta,
        fuenteUbicacion: geo.precision,
      }
    })

    if (!ubicacion) {
      ubicacion = await prisma.ubicacion.create({
        data: {
          provincia: provinciaParaGeoref || 'Desconocida',
          provinciaId: geo.provinciaId,
          departamento: etiqueta,
          localidad: datos.ubicacion.barrio,
          direccion: datos.ubicacion.direccion,
          latitud: geo.latitud,
          longitud: geo.longitud,
          fuenteUbicacion: geo.precision,
          // Siempre false para el pipeline. `es_centroide = true` marca las
          // filas CANÓNICAS de cada provincia: getProvincias() las lista como
          // catálogo y actualizar-centroides.ts las mueve. Antes una nota sin
          // ciudad creaba una fila así y ensuciaba el listado de provincias.
          esCentroide: false,
        }
      })
    }

    // El hecho y su primera cobertura van en una transacción: si la
    // cobertura falla (url es @unique, puede colisionar con una corrida
    // concurrente) el hecho no queda huérfano en la cola de revisión
    // sin ninguna fuente que el revisor pueda leer.
    await prisma.$transaction(async (tx) => {
      const hecho = await tx.hechoDelictivo.create({
        data: {
          tipoDelitoId: tipoDelito.id,
          fechaHecho: fechaHecho,
          anio,
          mes,
          ubicacionId: ubicacion!.id,
          cantidadVictimas: datos.cantidadVictimas || 1,
          cantidadHechos: 1,
          medioUtilizado: datos.medioUtilizado,
          fuenteId: ctx.fuenteId,
          confianza: 'PRELIMINAR',
          urlFuente: noticia.url,
          esAgregado: false,
          esCasoUsina: false,
          // Dos señales distintas piden revisión, y ninguna reemplaza a
          // la otra: la extracción puede estar segura del hecho pero la
          // deduplicación no pudo confirmar si es nuevo — o al revés.
          requiereRevision: (datos.requiereRevision ?? false) || dedup.requiereRevision,
          nombreVictima: datos.nombreVictima ?? null,
          // 'Si' o null, igual formato que escribe la ingesta oficial del
          // SAT, para que las vistas que cuentan femicidio = 'Si' incluyan
          // también los casos del pipeline.
          femicidio: datos.esFemicidio ? 'Si' : null,
        }
      })

      await tx.coberturaMediatica.create({
        data: {
          hechoDelictivoId: hecho.id,
          medio: noticia.medio,
          medioTipo: noticia.medioTipo,
          titulo: noticia.titulo,
          url: noticia.url,
          // La de la nota; si no la declara, la hora de la corrida (como antes).
          fechaPublicacion: noticia.fechaPublicacion ?? new Date(),
          resumen: datos.descripcionBreve,
          tipoCobertura: 'HECHO_INICIAL',
        }
      })
    })

    contadores.hechosNuevos++

  } else {
    // CASO B: Cobertura de hecho existente → solo CoberturaMediatica
    log('📎', `Cobertura existente (${dedup.razon}): ${noticia.titulo.slice(0, 50)}`)

    const tipoCobertura = clasificarCobertura(noticia.titulo, noticia.texto)
    const hechoId = dedup.hechoDelictivoId!

    // La cobertura y la promoción van juntas: el conteo es un
    // read-modify-write y dos corridas concurrentes podrían dejar el
    // hecho sin promover pese a superar el umbral.
    const promovido = await prisma.$transaction(async (tx) => {
      await tx.coberturaMediatica.create({
        data: {
          hechoDelictivoId: hechoId,
          medio: noticia.medio,
          medioTipo: noticia.medioTipo,
          titulo: noticia.titulo,
          url: noticia.url,
          // La de la nota; si no la declara, la hora de la corrida (como antes).
          fechaPublicacion: noticia.fechaPublicacion ?? new Date(),
          resumen: datos.descripcionBreve,
          tipoCobertura: tipoCobertura as 'HECHO_INICIAL' | 'ACTUALIZACION' | 'DETENCION' | 'MARCHA_RECLAMO' | 'PROCESO_JUDICIAL' | 'SENTENCIA' | 'ANIVERSARIO' | 'OPINION_EDITORIAL',
        }
      })

      // Con el nombre guardado, las próximas notas se comparan contra esa víctima.
      if (datos.nombreVictima) {
        await tx.hechoDelictivo.updateMany({
          where: { id: hechoId, nombreVictima: null },
          data: { nombreVictima: datos.nombreVictima },
        })
      }

      // Promoción automática a VERIFICADO: 3+ coberturas de 2+ medios.
      //
      // Antes bastaban 3 coberturas cualesquiera, y eso:
      // - pisaba decisiones humanas: un caso que un revisor marcó "no es
      //   homicidio" volvía a VERIFICADO con su tercera nota;
      // - sacaba de la cola casos que nadie miró, incluidos los marcados
      //   requiere_revision y los de código 0 (causa sin determinar);
      // - contaba tres notas del MISMO medio como verificación cruzada,
      //   cuando el esquema define VERIFICADO como "cruzado entre 2+ fuentes".
      const hecho = await tx.hechoDelictivo.findUnique({
        where: { id: hechoId },
        select: { confianza: true, requiereRevision: true, tipoDelito: { select: { codigoSnic: true } } },
      })
      if (!hecho || hecho.confianza !== 'PRELIMINAR' || hecho.requiereRevision || hecho.tipoDelito.codigoSnic === '0') {
        return false
      }
      const coberturas = await tx.coberturaMediatica.findMany({
        where: { hechoDelictivoId: hechoId },
        select: { medio: true },
      })
      const mediosDistintos = new Set(coberturas.map(c => c.medio)).size
      if (coberturas.length < 3 || mediosDistintos < 2) return false

      // La revisión humana manda: si alguien ya lo clasificó, no se toca. Tampoco
      // si la clasificación automática lo descartó (la nota nueva la hace releer).
      const revisiones = await tx.$queryRaw<Array<{ existe: number }>>`
        SELECT 1 AS existe FROM revisiones_pipeline
        WHERE hecho_id = ${hechoId}
          AND (clasificacion_humana IS NOT NULL OR clasificacion_llm = 'no_es_homicidio')
        LIMIT 1
      `
      if (revisiones.length > 0) return false

      await tx.hechoDelictivo.update({
        where: { id: hechoId },
        data: { confianza: 'VERIFICADO' }
      })
      return true
    })

    if (promovido) {
      log('✅', `Hecho promovido a VERIFICADO (3+ coberturas de 2+ medios)`)
    }

    contadores.coberturasVinculadas++
  }
}

// ════════════════════════════════════════════
// PROVEEDOR LLM
// ════════════════════════════════════════════

/**
 * Verifica el proveedor antes de empezar y, si no responde, prueba con el
 * perfil de respaldo (si tiene credenciales). Ver verificarProveedorLLM().
 */
async function prepararProveedorLLM(): Promise<{ ok: true } | { ok: false; motivo: string }> {
  const principal = await verificarProveedorLLM()
  for (const aviso of principal.avisos) log('⚠️', aviso)
  if (principal.ok) {
    log('✅', `Proveedor LLM responde: ${principal.config.descripcion} (${principal.ms} ms)`)
    return { ok: true }
  }

  const detalle = describirErrorProveedor(principal.status, principal.mensaje)
  log('🚨', `El proveedor LLM rechazó la llamada de prueba (${principal.config.descripcion}): ${detalle}`)

  const respaldo = perfilRespaldoDisponible()
  if (!respaldo) {
    return {
      ok: false,
      motivo: `El proveedor LLM no responde (${principal.config.descripcion}): ${detalle}. ` +
        'No hay perfil de respaldo con credenciales (PIPELINE_PERFIL_RESPALDO u OPENROUTER_API_KEY).',
    }
  }

  forzarPerfil(respaldo)
  const alternativo = await verificarProveedorLLM()
  for (const aviso of alternativo.avisos) log('⚠️', aviso)
  if (alternativo.ok) {
    log('🛟', `Se sigue con el perfil de respaldo "${respaldo}": ${alternativo.config.descripcion}`)
    return { ok: true }
  }
  forzarPerfil(null)
  return {
    ok: false,
    motivo: `No responde ni el proveedor principal (${detalle}) ni el respaldo "${respaldo}" ` +
      `(${describirErrorProveedor(alternativo.status, alternativo.mensaje)})`,
  }
}

// ════════════════════════════════════════════
// REGISTRO DE LA CORRIDA
// ════════════════════════════════════════════

/** Fila propia en corridas_pipeline (solo cuando no la maneja el agente). */
let corridaPropiaId: string | null = null

/**
 * Latido de la fila propia, con el progreso. Sin esto el panel mostraba toda
 * corrida de Actions como "sin señal" a los 10 minutos, con la barra en cero,
 * y su botón de cancelar no hacía nada.
 */
const LATIDO_PROPIO_MS = 30_000
let latidoPropio: ReturnType<typeof setInterval> | null = null

function empezarLatidoPropio(): void {
  const id = corridaPropiaId
  if (!id || latidoPropio) return
  latidoPropio = setInterval(() => {
    latidoCorrida(prisma, id, progreso)
      .then(({ cancelar }) => { if (cancelar) cortar('Cancelación pedida desde el panel') })
      .catch(() => { /* el historial es un extra: un corte de red no frena la corrida */ })
  }, LATIDO_PROPIO_MS)
  latidoPropio.unref()
}

/**
 * Registra la corrida en el historial. Devuelve false si no hay que scrapear:
 * el respaldo de Actions encontró la programada de hoy cubierta por el agente.
 */
async function registrarCorridaPropia(): Promise<boolean> {
  if (CORRIDA_ID_EXTERNA) return true
  const agente = ORIGEN === 'github-actions' ? 'github-actions' : `cli@${process.pid}`
  try {
    if (SOLO_SI_NO_CORRIO_HOY) {
      // El respaldo se queda con la clave del día (o con la programada que el
      // agente dejó en cola): si el agente se enciende más tarde, ve que ya se
      // hizo y no la repite.
      const respaldo = await tomarProgramadaParaRespaldo(prisma, fechaArgentina(), {
        origen: ORIGEN,
        parametros: PARAMETROS,
        agente,
      })
      if (!respaldo.correr) {
        log('✅', `No hace falta correr el respaldo: ${respaldo.detalle}`)
        return false
      }
      log('▶️', `Corre el respaldo: ${respaldo.detalle}`)
      corridaPropiaId = respaldo.corridaId
      return true
    }
    const corrida = await encolarCorrida(prisma, { origen: ORIGEN, parametros: PARAMETROS, enCursoPor: agente })
    corridaPropiaId = corrida?.id ?? null
  } catch (error) {
    // Sin la tabla (migración no aplicada) la corrida sigue igual: el
    // historial del panel es un extra, no una condición para scrapear.
    log('⚠️', `No se pudo registrar la corrida en el historial (${String(error).slice(0, 150)}); se corre igual`)
  }
  return true
}

async function finalizarCorridaPropia(resumen: ResumenCorrida | null, exitCode: number, cancelada = false) {
  if (latidoPropio) {
    clearInterval(latidoPropio)
    latidoPropio = null
  }
  if (!corridaPropiaId) return
  try {
    const { estado, error } = estadoFinal(exitCode, cancelada, resumen)
    await finalizarCorrida(prisma, corridaPropiaId, { estado, resumen, error, exitCode, progreso })
  } catch (error) {
    log('⚠️', `No se pudo cerrar la corrida en el historial: ${String(error).slice(0, 150)}`)
  }
}

// ════════════════════════════════════════════
// FUNCIÓN PRINCIPAL
// ════════════════════════════════════════════

let browserIniciado = false

async function main(): Promise<number> {
  log('🚀', 'Pipeline de Medios Periodísticos')
  log('⚙️', `Modo: ${DRY_RUN ? '🔍 DRY RUN' : '💾 ESCRITURA REAL'}`)
  log('⚙️', `Alcance: ${describirAlcance(PARAMETROS)}`)
  log('⚙️', `Máximo noticias por medio: ${MAX_NOTICIAS}`)
  log('⚙️', `Confianza mínima: ${CONFIANZA_MINIMA}%`)
  log('⚙️', `Origen: ${ORIGEN}${CORRIDA_ID_EXTERNA ? ` (agente ${process.env.PIPELINE_AGENTE_NOMBRE?.trim() || 'local'})` : ''}`)

  // Filtrar medios según el alcance pedido
  const { seleccionados: medios, desconocidos } = seleccionarMedios(MEDIOS, PARAMETROS)
  if (desconocidos.length > 0) log('⚠️', `Medios desconocidos, se ignoran: ${desconocidos.join(', ')}`)

  if (medios.length === 0) {
    log('❌', 'Ningún medio coincide con el alcance pedido')
    log('📋', 'Medios disponibles:', MEDIOS.map(m => m.id))
    return 1
  }

  // Respaldo de Actions: si la programada de hoy ya la cubrió el agente
  // local, no hay nada que hacer.
  if (!(await registrarCorridaPropia())) return 0
  empezarLatidoPropio()

  log('📰', `Medios a scrapear (${medios.length}): ${medios.map(m => m.nombre).join(', ')}`)
  emitirProgreso({ totalMedios: medios.length, fase: 'verificando-llm' })

  const resultadosMedios: ResultadoMedio[] = []
  let motivoFallo: string | undefined

  // ── Proveedor LLM: antes de gastar un solo minuto de browser ──
  const proveedor = await prepararProveedorLLM()
  if (!proveedor.ok) {
    motivoFallo = proveedor.motivo
  } else {
    motivoFallo = await recorrerMedios(medios, resultadosMedios)
    if (!motivoFallo) {
      cerrarBrowser()
      await mantenerCasos(prisma, { dryRun: DRY_RUN, log, textos: textosDeLaCorrida })
    }
  }

  // ── Resumen final ──
  const llm = saludLLM.resumen()
  if (!motivoFallo && saludLLM.sinNingunExito()) {
    motivoFallo = `ninguna de las ${llm.llamadas} llamadas al LLM tuvo éxito` +
      (llm.ultimoError ? ` (último error: ${describirErrorProveedor(llm.ultimoError.status, llm.ultimoError.mensaje)})` : '')
  }
  const sinSnapshot = resultadosMedios.filter(r => r.problema?.startsWith('no se pudo abrir')).length
  if (!motivoFallo && resultadosMedios.length > 0 && sinSnapshot === resultadosMedios.length) {
    motivoFallo = 'el browser no pudo abrir ninguno de los medios'
  }

  const resumen: ResumenCorrida = {
    ...contadores,
    modo: DRY_RUN ? 'DRY RUN' : 'PRODUCCIÓN',
    estado: motivoFallo ? 'fallida' : 'ok',
    ...(motivoFallo ? { motivoFallo } : {}),
    perfilLLM: getConfigActiva().descripcion,
    llm,
    medios: resultadosMedios,
    tiemposMs: {
      browser: metricas.tiempoBrowserMs,
      identificacionLLM: metricas.tiempoIdentificacionLLMMs,
      extraccionLLM: metricas.tiempoExtraccionLLMMs,
      dedup: metricas.tiempoDedupMs,
    },
    llamadasLLM: { ...metricas.llamadasLLM },
  }

  emitirProgreso({ fase: 'finalizando' })
  log('', '═'.repeat(60))
  if (motivoFallo) log('🚨', `Pipeline FALLIDO: ${motivoFallo}`)
  else log('🎉', 'Pipeline completado')
  log('📊', 'Resumen:', {
    noticiasScrapeadas: contadores.noticiasScrapeadas,
    hechosExtraidos: contadores.hechosExtraidos,
    hechosNuevos: contadores.hechosNuevos,
    coberturasVinculadas: contadores.coberturasVinculadas,
    duplicados: contadores.duplicados,
    descartados: contadores.descartados,
    modo: resumen.modo,
    estado: resumen.estado,
    // Tiempos por fase y llamadas al LLM — sin esto no se puede comparar
    // contra la línea de base (79 min, 66 medios, 22/8). Ver el comentario
    // en la constante `metricas`.
    tiemposMs: {
      browser: metricas.tiempoBrowserMs,
      identificacionLLM: metricas.tiempoIdentificacionLLMMs,
      extraccionLLM: metricas.tiempoExtraccionLLMMs,
      dedup: metricas.tiempoDedupMs,
    },
    llamadasLLM: {
      identificacion: metricas.llamadasLLM.identificacion,
      extraccion: metricas.llamadasLLM.extraccion,
    },
    llm,
  })
  for (const r of resultadosMedios.filter(r => r.problema)) {
    log('⚠️', `${r.medio}: ${r.problema}`)
  }
  // Una sola línea legible por máquina, para el agente local y cualquier otro
  // consumidor que no quiera parsear el log libre.
  console.log(formatearEvento({ tipo: 'resumen', resumen }))

  const exitCode = motivoFallo ? 1 : 0

  // Actualizar fecha de la fuente
  if (!DRY_RUN && (contadores.hechosNuevos > 0 || contadores.coberturasVinculadas > 0) && fuenteId) {
    await prisma.fuente.update({
      where: { id: fuenteId },
      data: { ultimaActualizacion: new Date() }
    })
  }

  await finalizarCorridaPropia(resumen, exitCode)
  return exitCode
}

let fuenteId: string | null = null

/** Abre el navegador. Devuelve el motivo si no se puede usar. */
function iniciarBrowser(): string | undefined {
  // Se usa la ruta explícita dentro de node_modules en vez del PATH, para no
  // depender de un binario global de versión desconocida ni de un PATH inyectado.
  try {
    log('✅', `agent-browser encontrado en ${resolverEjecutable()}`)
  } catch (error) {
    if (error instanceof EjecutableNoEncontradoError) return error.message
    throw error
  }
  const versionAB = ab(comandos.version(), 5000)
  if (!versionAB) return 'agent-browser está instalado pero no responde (probá: npx agent-browser install)'
  log('✅', `agent-browser ${versionAB}`)
  browserIniciado = true
  return prewarmDaemon() ? undefined : 'no se pudo iniciar el browser (agent-browser)'
}

const DIA_MS = 86_400_000

/**
 * Fecha desde la que interesan las notas. Las que se descartan no quedan en la
 * base, así que sin este corte se volvían a analizar todos los días mientras
 * siguieran en la portada. Se cuenta desde la última corrida completa: si el
 * pipeline estuvo caído una semana, la siguiente mira esa semana.
 */
async function fechaDeCorte(): Promise<Date> {
  const tope = Date.now() - 30 * DIA_MS
  if (PARAMETROS.medios.length > 0 || PARAMETROS.provincias.length > 0) return new Date(tope)
  try {
    const previa = await prisma.corridaPipeline.findFirst({
      where: { claveUnica: { not: null }, estado: 'completada' },
      orderBy: { creadaAt: 'desc' },
      select: { creadaAt: true },
    })
    return new Date(Math.max(tope, (previa?.creadaAt.getTime() ?? 0) - 2 * DIA_MS))
  } catch {
    return new Date(tope)
  }
}

/**
 * Recorre los medios en dos vueltas: primero todos por HTTP, varios a la vez;
 * después, con navegador y de a uno, los que no se dejaron leer. Devuelve el
 * motivo si hubo que cortar la corrida, o undefined.
 */
async function recorrerMedios(
  medios: MedioConfig[],
  resultadosMedios: ResultadoMedio[]
): Promise<string | undefined> {
  // Obtener o crear fuente periodística. En dry-run no se crea nada.
  const existente = await prisma.fuente.findFirst({ where: { nombre: 'Medios Periodísticos' } })
  if (existente) {
    fuenteId = existente.id
  } else if (!DRY_RUN) {
    const creada = await prisma.fuente.create({
      data: {
        nombre: 'Medios Periodísticos',
        tipo: 'PERIODISTICA',
        urlBase: 'https://opencode.ai',
        frecuencia: 'diaria',
        confianzaDefault: 'PRELIMINAR',
        activa: true,
      }
    })
    fuenteId = creada.id
    log('📝', 'Fuente "Medios Periodísticos" creada')
  }

  // Cargar mapa de tipos de delito
  const tiposDelito = await prisma.tipoDelito.findMany()
  const ctx: ContextoInsercion = {
    fuenteId: fuenteId ?? 'dry-run',
    tipoPorCodigo: new Map(tiposDelito.map(t => [t.codigoSnic, t])),
  }
  const corte = await fechaDeCorte()
  log('🗓️', `Se analizan las notas publicadas desde el ${fechaArgentina(corte)}`)

  const analizar = crearLimite(NOTAS_A_LA_VEZ)
  let terminados = 0

  const procesarMedio = async (medio: MedioConfig, { noticias, duplicadasTempranas, resultado }: MedioLeido) => {
    resultadosMedios.push(resultado)
    const recientes = noticias.filter(n => !n.fechaPublicacion || n.fechaPublicacion >= corte)
    if (recientes.length < noticias.length) {
      log('🗓️', `${medio.nombre}: ${noticias.length - recientes.length} nota(s) vieja(s), no se analizan`)
    }
    resultado.extraidas = recientes.length
    contadores.noticiasScrapeadas += recientes.length
    contadores.duplicados += duplicadasTempranas

    await Promise.all(recientes.map(noticia => analizar(async () => {
      if (saludLLM.motivoParaAbortar()) return
      try {
        await procesarNoticia(noticia, ctx)
      } catch (error) {
        // Un error de base en UNA noticia (conexión cortada, una URL que otra
        // corrida insertó un instante antes) no tira abajo el resto.
        if ((error as { code?: string })?.code === 'P2002') {
          log('⏭️', `URL registrada por otra corrida en paralelo: ${noticia.url.slice(0, 60)}`)
          contadores.duplicados++
        } else {
          log('❌', `Error procesando ${noticia.url.slice(0, 80)}: ${String(error).slice(0, 200)}`)
          contadores.descartados++
        }
      }
      emitirProgreso()
    })))
    emitirProgreso({ medioIndice: ++terminados, medio: medio.nombre })
  }

  // ── Primera vuelta: lectura directa ──
  const paraNavegador: MedioConfig[] = []
  const leer = crearLimite(MEDIOS_A_LA_VEZ)
  emitirProgreso({ fase: 'extrayendo' })
  await Promise.all(medios.map(async medio => {
    const leido = await leer(async () => (saludLLM.motivoParaAbortar() ? undefined : leerMedioDirecto(medio)))
    if (leido === null) paraNavegador.push(medio)
    else if (leido) await procesarMedio(medio, leido)
  }))

  // ── Segunda vuelta: navegador ──
  if (paraNavegador.length > 0 && !saludLLM.motivoParaAbortar()) {
    log('🌐', `Con navegador (${paraNavegador.length}): ${paraNavegador.map(m => m.nombre).join(', ')}`)
    const falla = iniciarBrowser()
    if (falla) log('❌', falla)
    for (const medio of paraNavegador) {
      if (falla) {
        resultadosMedios.push({
          medio: medio.nombre, identificadas: 0, extraidas: 0,
          problema: `no se pudo abrir la sección (${falla})`,
        })
        continue
      }
      if (saludLLM.motivoParaAbortar()) break
      emitirProgreso({ medio: medio.nombre, fase: 'navegando' })
      await procesarMedio(medio, await scrapearMedio(medio))
    }
  }

  const abortar = saludLLM.motivoParaAbortar()
  if (abortar) log('🚨', `Se cortó la corrida: ${abortar}`)
  return abortar ?? undefined
}

/** Cierra el browser de esta corrida si se llegó a abrir. */
function cerrarBrowser() {
  if (!browserIniciado) return
  browserIniciado = false
  ejecutarBrowser(comandos.cerrar(), { timeoutMs: 15000 })
}

// Cancelación desde el panel (el agente manda SIGTERM; una corrida de Actions
// o de consola la ve en su latido) o Ctrl+C en la consola: se cierra el browser
// para no dejar un Chrome huérfano en la computadora.
let saliendoPorSenal = false
function cortar(motivo: string): void {
  if (saliendoPorSenal) return
  saliendoPorSenal = true
  log('🛑', `${motivo}: se cierra el browser y se corta la corrida`)
  cerrarBrowser()
  setTimeout(() => process.exit(130), 5000).unref()
  finalizarCorridaPropia(null, 130, true)
    .finally(() => prisma.$disconnect())
    .finally(() => process.exit(130))
}
for (const senal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(senal, () => cortar(`Señal ${senal}`))
}

main()
  .then(codigo => { process.exitCode = codigo })
  .catch(async e => {
    log('❌', 'Error fatal:', e instanceof Error ? { mensaje: e.message, stack: e.stack } : e)
    await finalizarCorridaPropia(null, 1)
    process.exitCode = 1
  })
  .finally(async () => {
    cerrarBrowser()
    await prisma.$disconnect()
  })
  // Sin esto, una conexión que el proveedor del LLM dejó colgada mantiene vivo el
  // proceso: el 30/12/2026 una corrida terminada siguió abierta una hora.
  .finally(() => process.exit())
