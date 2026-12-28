/**
 * Lee secciones y notas con un pedido HTTP común, sin abrir un navegador.
 *
 * Una sección abierta en Chrome tarda segundos y va de a una, porque hay un
 * solo navegador. Por HTTP se leen varios medios a la vez. Los sitios que no lo
 * permiten (arman la página con JavaScript o rechazan el pedido) siguen por el
 * navegador, como antes: ver scrapear-medios.ts.
 */

import { JSDOM, VirtualConsole } from 'jsdom'
import { MAX_CHARS_CONTENIDO, SELECTORES_CONTENIDO, SELECTORES_FECHA_PUBLICACION } from './browser-cmd'
import { esDestinoPermitido, validarDestino } from './url-segura'

const TIEMPO_MAXIMO_MS = 25_000
const BYTES_MAXIMOS = 4_000_000
const REDIRECCIONES_MAXIMAS = 5
/** Menos enlaces que esto es una página armada con JavaScript o un aviso de bloqueo, no una sección. */
export const MINIMO_ENLACES = 8
const MAXIMO_ENLACES = 80

const CABECERAS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml',
  'Accept-Language': 'es-AR,es;q=0.9',
}

/** jsdom avisa por cada hoja de estilo que no entiende: acá no importan. */
const SIN_AVISOS = new VirtualConsole()

export interface Pagina {
  url: string
  html: string
}

export interface Enlace {
  titulo: string
  url: string
}

export interface NotaLeida {
  titulo: string
  texto: string
  publicada: string
}

function decodificar(bytes: Uint8Array, tipo: string): string {
  const inicio = new TextDecoder('latin1').decode(bytes.subarray(0, 2048))
  const juego = /charset=["']?([\w-]+)/i.exec(tipo)?.[1] ?? /charset=["']?([\w-]+)/i.exec(inicio)?.[1] ?? 'utf-8'
  try {
    return new TextDecoder(juego).decode(bytes)
  } catch {
    return new TextDecoder().decode(bytes)
  }
}

async function leerCuerpo(respuesta: Response): Promise<Uint8Array> {
  const partes: Uint8Array[] = []
  let total = 0
  if (!respuesta.body) return new Uint8Array()
  for await (const parte of respuesta.body as unknown as AsyncIterable<Uint8Array>) {
    total += parte.length
    if (total > BYTES_MAXIMOS) throw new Error('página demasiado grande')
    partes.push(parte)
  }
  return Buffer.concat(partes)
}

/** Baja una página. Cada redirección se valida: el destino lo elige un sitio de terceros. */
export async function bajarPagina(url: string, pedir: typeof fetch = fetch): Promise<Pagina> {
  const corte = AbortSignal.timeout(TIEMPO_MAXIMO_MS)
  let actual = validarDestino(url)
  for (let i = 0; i <= REDIRECCIONES_MAXIMAS; i++) {
    const respuesta = await pedir(actual, { headers: CABECERAS, redirect: 'manual', signal: corte })
    const destino = respuesta.headers.get('location')
    if (respuesta.status >= 300 && respuesta.status < 400 && destino) {
      await respuesta.body?.cancel()
      actual = validarDestino(new URL(destino, actual).toString())
      continue
    }
    const tipo = respuesta.headers.get('content-type') ?? ''
    if (!respuesta.ok || !/html/i.test(tipo)) {
      await respuesta.body?.cancel()
      throw new Error(respuesta.ok ? `no es una página (${tipo})` : `HTTP ${respuesta.status}`)
    }
    return { url: actual, html: decodificar(await leerCuerpo(respuesta), tipo) }
  }
  throw new Error('demasiadas redirecciones')
}

const limpiar = (t: string | null | undefined) => (t ?? '').replace(/\s+/g, ' ').trim()

/** eldia.com y www.eldia.com son el mismo sitio; un aviso en otro dominio no. */
const sitio = (url: string) => new URL(url).hostname.replace(/^www\./, '')

/** Enlaces de la sección que parecen notas: mismo sitio, con un título de verdad y sin repetir. */
export function enlacesDeSeccion({ html, url }: Pagina): Enlace[] {
  const { document } = new JSDOM(html, { url, virtualConsole: SIN_AVISOS }).window
  const propio = sitio(url)
  const porUrl = new Map<string, string>()
  for (const a of document.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    let destino: URL
    try {
      destino = new URL(a.getAttribute('href')!, url)
    } catch {
      continue
    }
    destino.hash = ''
    if (!esDestinoPermitido(destino.toString()) || sitio(destino.toString()) !== propio) continue
    if (destino.pathname.length < 12 || destino.toString() === url) continue
    const titulo = [
      a.querySelector('h1,h2,h3,h4')?.textContent,
      a.textContent,
      a.getAttribute('title'),
      a.getAttribute('aria-label'),
      a.querySelector('img')?.getAttribute('alt'),
      // En muchos diarios el enlace envuelve solo la foto y el título está al lado.
      a.closest('article')?.querySelector('h1,h2,h3,h4')?.textContent,
    ].map(t => limpiar(t).replace(/^Leer más sobre /i, '')).find(t => t.length >= 25)
    if (!titulo) continue
    const clave = destino.toString()
    if (!porUrl.has(clave)) porUrl.set(clave, titulo.slice(0, 220))
  }
  return [...porUrl].slice(0, MAXIMO_ENLACES).map(([u, titulo]) => ({ url: u, titulo }))
}

/** Lista con la forma de un snapshot del navegador: el mismo prompt sirve para los dos caminos. */
export function comoSnapshot(enlaces: Enlace[]): string {
  return enlaces.map((e, i) => `- link "${e.titulo.replace(/"/g, "'")}" [ref=e${i + 1}]`).join('\n')
}

function datosEstructurados(document: Document): { cuerpo: string; publicada: string } {
  let cuerpo = ''
  let publicada = ''
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    const crudo = s.textContent ?? ''
    publicada ||= /"datePublished"\s*:\s*"([^"]{8,40})"/.exec(crudo)?.[1] ?? ''
    const m = /"articleBody"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(crudo)
    if (m && !cuerpo) {
      try {
        cuerpo = JSON.parse(m[1])
      } catch { /* JSON-LD mal armado: se usa el cuerpo visible */ }
    }
  }
  return { cuerpo, publicada }
}

/** Título, texto y fecha de una nota. Texto vacío si la página no los trae sin JavaScript. */
export function extraerNota({ html, url }: Pagina): NotaLeida {
  const { document } = new JSDOM(html, { url, virtualConsole: SIN_AVISOS }).window
  const { cuerpo, publicada } = datosEstructurados(document)

  let texto = ''
  document.querySelectorAll('script,style,noscript,aside,nav,footer,form,iframe').forEach(e => e.remove())
  for (const selector of [...SELECTORES_CONTENIDO, 'main', 'body']) {
    // El más largo: en muchas portadas hay varios <article> y el primero es una nota relacionada.
    for (const el of document.querySelectorAll(selector)) {
      const parrafos = [...el.querySelectorAll('p')].map(p => limpiar(p.textContent)).filter(p => p.length > 30)
      const candidato = parrafos.join('\n')
      if (candidato.length > texto.length) texto = candidato
    }
    if (texto.length > 400) break
  }
  const estructurado = limpiar(cuerpo.replace(/<[^>]+>/g, ' '))
  if (estructurado.length > texto.length) texto = estructurado

  let fecha = ''
  for (const selector of SELECTORES_FECHA_PUBLICACION) {
    const el = document.querySelector(selector)
    fecha = limpiar(el?.getAttribute('content') ?? el?.getAttribute('datetime'))
    if (fecha) break
  }
  const titulo =
    limpiar(document.querySelector('meta[property="og:title"]')?.getAttribute('content')) ||
    limpiar(document.querySelector('h1')?.textContent) ||
    limpiar(document.title)
  return { titulo, texto: texto.slice(0, MAX_CHARS_CONTENIDO), publicada: (fecha || publicada).slice(0, 64) }
}
