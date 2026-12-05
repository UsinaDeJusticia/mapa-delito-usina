/**
 * Qué clase de nota es, antes de decidir si puede crear un hecho nuevo.
 *
 * El pipeline solo debe crear un HechoDelictivo a partir de un SUCESO: un
 * crimen que se cometió o se descubrió. Las notas de juicios, sentencias,
 * aniversarios y opinión hablan de un crimen que ya existe (o de uno de
 * hace años que no está en la base): contarlas como hechos nuevos infla las
 * cifras y duplica los casos en el mapa. El 19/11/2026 "La Corte dejó firme
 * la perpetua para un hombre que apuñaló a su expareja" entró como hecho nuevo.
 *
 * Hay dos señales y se combinan:
 * 1. El modelo, que devuelve `tipo_nota` en la extracción.
 * 2. Una regla determinista sobre el título y el resumen. No reemplaza al
 *    modelo: lo corrige cuando clasifica como suceso una nota que claramente
 *    es un juicio o un aniversario. Es conservadora a propósito: "detuvieron",
 *    "imputado", "homicidio", "opinión" o "recordaron" solos NO alcanzan,
 *    porque aparecen en sucesos nuevos ("los vecinos recordaron al joven").
 *    La opinión la detecta solo el modelo.
 */

export const TIPOS_NOTA = ['suceso', 'seguimiento_judicial', 'aniversario', 'opinion'] as const
export type TipoNota = (typeof TIPOS_NOTA)[number]

/** Lo que no se puede clasificar se trata como suceso: no perder un caso real por un campo ausente. */
export function tipoNotaValido(valor: unknown): TipoNota | null {
  return typeof valor === 'string' && (TIPOS_NOTA as readonly string[]).includes(valor) ? (valor as TipoNota) : null
}

const JUDICIAL = [
  // "condenaron el crimen" (la comunidad condena el hecho) no es una sentencia.
  // Una condena judicial lleva la pena cerca: prisión, perpetua, reclusión.
  /\bcondenad[oa]s?\b.{0,40}\b(prision|perpetua|reclusion|pena)\b/,
  /\bcondeno\b.{0,40}\b(prision|perpetua|reclusion|pena)\b/,
  /\bcondenaron\b.{0,40}\b(prision|perpetua|reclusion|pena)\b/,
  /\bpena de (prision|muerte)\b/,
  /\babsuel[tv][oa]s?\b/,
  /\babsolv(ieron|io)\b/,
  /\babsolucion\b/,
  /\bdict[oó] sentencia\b/,
  /\bsentencia firme\b/,
  /\bdej[oó] firme la (perpetua|pena|condena|sentencia|absolucion)\b/,
  /\bsentenci[oó] a\b/,
  /\bjuicio (oral|por jurados?)\b/,
  /\bpedid[oa]s? de condena\b/,
  /\belevaci[oó]n a juicio\b/,
  /\belevad[oa] a juicio\b/,
  /\bcasaci[oó]n\b/,
  /\bcamara de (apelaciones|casaci)/,
]

const ANIVERSARIO = [
  // "a un año de su salida de prisión" no es un aniversario: hace falta
  // una frase de crimen, y que la nota no sea un hallazgo ni un hecho nuevo.
  /\ba (\w+|\d+) anos? (del|de la) (crimen|asesinato|homicidio|femicidio|muerte|ataque)\b/,
  /\bun ano (del|de la) (crimen|asesinato|homicidio|femicidio|muerte)\b/,
  /\baniversario\b/,
  /\bmarcha a un ano\b/,
]

function normalizar(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
}

/** Regla determinista sobre titular y resumen. null si no hay señal clara. */
/** Un hallazgo o un hecho nuevo describe un suceso, aunque mencione un crimen anterior. */
const HALLAZGO = /\b(descubr|hallaron|hallad|encontr|rescat|detuvi|detuvo|detuvieron|mato|mataron)/

export function detectarTipoNotaPorTexto(titulo: string, resumen?: string | null): TipoNota | null {
  const texto = normalizar(`${titulo} ${resumen ?? ''}`)
  if (JUDICIAL.some(r => r.test(texto))) return 'seguimiento_judicial'
  if (ANIVERSARIO.some(r => r.test(texto)) && !HALLAZGO.test(texto)) return 'aniversario'
  return null
}

/**
 * ¿Puede esta nota crear un hecho nuevo? Solo un suceso. La regla determinista
 * manda cuando detecta un juicio, aniversario u opinión, aunque el modelo haya
 * dicho "suceso".
 */
export function esSucesoNuevo(
  tipoModelo: TipoNota | null,
  titulo: string,
  resumen?: string | null,
): boolean {
  const porTexto = detectarTipoNotaPorTexto(titulo, resumen)
  if (porTexto !== null) return false
  return tipoModelo === null || tipoModelo === 'suceso'
}
