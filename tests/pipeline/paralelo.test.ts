import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { crearLimite, crearTurnos } from '../../src/lib/pipeline/paralelo'

const dormir = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

describe('crearLimite', () => {
  test('nunca supera el máximo y termina todas las tareas, aunque alguna falle', async () => {
    const conLimite = crearLimite(3)
    let ahora = 0
    let pico = 0
    const resultados = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => conLimite(async () => {
      pico = Math.max(pico, ++ahora)
      await dormir(2)
      ahora--
      if (i === 4) throw new Error('falla')
      return i
    })))
    assert.equal(pico, 3)
    assert.equal(resultados.filter(r => r.status === 'fulfilled').length, 11)
  })
})

describe('crearTurnos', () => {
  test('misma clave: de a una y en orden; claves distintas: a la vez', async () => {
    const porTurno = crearTurnos()
    const pasos: string[] = []
    const tarea = (nombre: string, ms: number) => async () => {
      pasos.push(`+${nombre}`)
      await dormir(ms)
      pasos.push(`-${nombre}`)
    }
    await Promise.all([porTurno('chaco', tarea('a', 15)), porTurno('chaco', tarea('b', 1)), porTurno('salta', tarea('c', 1))])
    assert.ok(pasos.indexOf('-a') < pasos.indexOf('+b'), 'b empezó antes de que terminara a')
    assert.ok(pasos.indexOf('+c') < pasos.indexOf('-a'), 'c esperó a otra provincia')
  })

  test('sin provincia espera a todas, y las siguientes la esperan', async () => {
    const porTurno = crearTurnos()
    const pasos: string[] = []
    await Promise.all([
      porTurno('chaco', async () => { await dormir(10); pasos.push('chaco') }),
      porTurno(null, async () => { await dormir(5); pasos.push('general') }),
      porTurno('salta', async () => { pasos.push('salta') }),
    ])
    assert.deepEqual(pasos, ['chaco', 'general', 'salta'])
  })

  test('una tarea que falla no traba a la siguiente', async () => {
    const porTurno = crearTurnos()
    await assert.rejects(porTurno('chaco', async () => { throw new Error('x') }))
    assert.equal(await porTurno('chaco', async () => 7), 7)
  })
})
