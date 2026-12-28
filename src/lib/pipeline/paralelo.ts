/** Dos piezas para que la corrida trabaje en paralelo sin duplicar casos. */

/** Deja correr como mucho `maximo` tareas a la vez; el resto espera su turno. */
export function crearLimite(maximo: number) {
  let enCurso = 0
  const espera: Array<() => void> = []
  return async function conLimite<T>(tarea: () => Promise<T>): Promise<T> {
    if (enCurso >= maximo) await new Promise<void>(seguir => espera.push(seguir))
    else enCurso++
    try {
      return await tarea()
    } finally {
      const siguiente = espera.shift()
      if (siguiente) siguiente() // hereda el lugar: enCurso no cambia
      else enCurso--
    }
  }
}

/**
 * Las tareas con la misma clave van de a una y en orden; las de claves
 * distintas, a la vez. Sin clave, la tarea espera a todas y todas la esperan.
 *
 * Es lo que evita que dos diarios que cuentan el mismo crimen al mismo tiempo
 * lo carguen dos veces: la segunda nota busca parecidos cuando la primera ya
 * está guardada.
 */
export function crearTurnos() {
  const ultimas = new Map<string, Promise<unknown>>()
  let ultimaGeneral: Promise<unknown> = Promise.resolve()
  return function porTurno<T>(clave: string | null, tarea: () => Promise<T>): Promise<T> {
    const previas = clave === null
      ? [ultimaGeneral, ...ultimas.values()]
      : [ultimaGeneral, ultimas.get(clave)]
    const resultado = Promise.all(previas).then(tarea)
    const fin = resultado.catch(() => undefined)
    if (clave === null) {
      ultimaGeneral = fin
      ultimas.clear()
    } else {
      ultimas.set(clave, fin)
    }
    return resultado
  }
}
