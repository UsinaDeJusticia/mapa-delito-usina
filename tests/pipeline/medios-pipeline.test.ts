/**
 * Invariantes de la lista MEDIOS.
 *
 * Antes este test parseaba el texto de scrapear-medios.ts con regex, porque ese
 * archivo ejecuta el pipeline al importarse y no se podía leer la lista de otra
 * forma. Al extraer MEDIOS a un módulo propio —que el health-check también
 * necesita— pasó a poder importarse de verdad: con tipos, sin regex, y sin que
 * un cambio de formato del archivo rompa el test por el motivo equivocado.
 *
 * La lista estuvo recortada a 13 medios porque la corrida usaba GitHub Actions
 * como servidor (~80 min/día con 66 medios). Desde diciembre de 2026 corre en
 * Cloudflare y lee varios medios a la vez, así que el recorte dejó de hacer falta.
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { MEDIOS } from '../../src/config/medios-pipeline'

/** La URL que el pipeline visita: urlPoliciales gana, url es el legado. */
function urlDe(m: (typeof MEDIOS)[number]): string {
  return m.urlPoliciales || m.url || ''
}

describe('la lista MEDIOS no tiene entradas rotas', () => {
  test('hay medios cargados', () => {
    assert.ok(MEDIOS.length > 50, `esperaba más de 50 medios, encontré ${MEDIOS.length}`)
  })

  test('ningún id se repite', () => {
    const vistos = new Set<string>()
    const repetidos: string[] = []
    for (const m of MEDIOS) {
      if (vistos.has(m.id)) repetidos.push(m.id)
      vistos.add(m.id)
    }
    assert.deepEqual(repetidos, [], `ids duplicados: ${repetidos.join(', ')}`)
  })

  test('todos tienen una URL efectiva', () => {
    // Un medio sin url ni urlPoliciales se saltea en silencio en la corrida.
    const sinUrl = MEDIOS.filter(m => urlDe(m) === '')
    assert.deepEqual(sinUrl.map(m => m.id), [])
  })

  test('toda URL usa http o https', () => {
    for (const m of MEDIOS) {
      assert.match(urlDe(m), /^https?:\/\//, `${m.id}: URL sin esquema (${urlDe(m)})`)
    }
  })

  test('ningún id tiene espacios ni mayúsculas', () => {
    // Los ids se usan en --medio=<id> desde la línea de comandos.
    for (const m of MEDIOS) {
      assert.match(m.id, /^[a-z0-9]+$/, `${m.id}: el id debería ser alfanumérico minúscula`)
    }
  })

  test('todos tienen nombre legible', () => {
    for (const m of MEDIOS) {
      assert.ok(m.nombre && m.nombre.trim().length > 0, `${m.id} sin nombre`)
    }
  })
})

describe('los medios con fallo inequívoco están desactivados', () => {
  // DNS que no resuelve y TLS inválido: no hay WAF de por medio, así que el
  // veredicto es concluyente. Cada uno gastaba tiempo de la corrida diaria.
  const MUERTOS = {
    jornada: 'dominio no resuelve',
    lamanana: 'dominio no resuelve',
    cadenaargentina: 'certificado TLS inválido',
  }

  for (const [id, motivo] of Object.entries(MUERTOS)) {
    test(`${id} está desactivado (${motivo})`, () => {
      assert.equal(MEDIOS.find(m => m.id === id)?.activo, false)
    })
  }
})

describe('cobertura por provincia', () => {
  test('todas las provincias tienen al menos un medio encendido', () => {
    const PROVINCIAS = [
      'Buenos Aires', 'Catamarca', 'Chaco', 'Chubut', 'Córdoba', 'Corrientes', 'Entre Ríos', 'Formosa',
      'Jujuy', 'La Pampa', 'La Rioja', 'Mendoza', 'Misiones', 'Neuquén', 'Río Negro', 'Salta', 'San Juan',
      'San Luis', 'Santa Cruz', 'Santa Fe', 'Santiago del Estero', 'Tierra del Fuego', 'Tucumán',
    ]
    const cubiertas = new Set(MEDIOS.filter(m => m.activo !== false).map(m => m.provincia))
    assert.deepEqual(PROVINCIAS.filter(p => !cubiertas.has(p)), [])
    // CABA no tiene medio propio: la cubren los nacionales.
    assert.ok(MEDIOS.filter(m => m.activo !== false && (m.provincia === 'Nacional' || m.tipo === 'nacional')).length >= 3)
  })
})

describe('los medios con paywall conocido están desactivados', () => {
  test('tienePaywall implica activo:false', () => {
    // Un medio con muro de pago consume tiempo de la corrida y no deja extraer
    // el cuerpo de la nota.
    const contradictorios = MEDIOS.filter(m => m.tienePaywall === true && m.activo !== false)
    assert.deepEqual(
      contradictorios.map(m => m.id),
      [],
      'hay medios marcados con paywall pero activos'
    )
  })
})
