/**
 * Dos casos de la misma ciudad comparten coordenadas y un pin tapaba al otro.
 * Los abre en espiral alrededor del punto (unos cientos de metros): el lugar
 * que se muestra es la localidad, no una dirección.
 */
const PASO = 0.004 // grados, ~400 m
const ANGULO = 2.4 // radianes: reparte los puntos sin alinearlos

export function separarPuntos<T extends { latitud: number; longitud: number }>(hechos: T[]): T[] {
  const vistos = new Map<string, number>()
  return hechos.map(hecho => {
    const clave = `${hecho.latitud},${hecho.longitud}`
    const n = vistos.get(clave) ?? 0
    vistos.set(clave, n + 1)
    if (n === 0) return hecho
    const radio = PASO * Math.sqrt(n)
    return {
      ...hecho,
      latitud: hecho.latitud + radio * Math.sin(n * ANGULO),
      longitud: hecho.longitud + radio * Math.cos(n * ANGULO),
    }
  })
}
