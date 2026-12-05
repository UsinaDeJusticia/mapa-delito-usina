import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { detectarTipoNotaPorTexto, esSucesoNuevo, tipoNotaValido } from '../../src/lib/pipeline/tipo-nota'
import { validarExtraccion } from '../../src/lib/pipeline/schemas-llm'

// Titulares reales del log de Cloudflare del 19/11/2026 (Infobae y El Día).
describe('titulares reales del 19/11/2026', () => {
  test('un juicio con perpetua no crea un hecho nuevo', () => {
    const t = 'La Corte dejó firme la perpetua para un hombre que apuñaló a su expareja e intentó hacer pasar el femicidio por un suicidio'
    assert.equal(detectarTipoNotaPorTexto(t), 'seguimiento_judicial')
    assert.equal(esSucesoNuevo('suceso', t), false, 'aunque el modelo diga suceso')
  })

  test('una imputación se decide por el modelo, no por la palabra: el mismo titular puede ser un crimen nuevo', () => {
    const t = 'Imputaron por homicidio a los cinco policías investigados por la muerte de Franco Jara en una comisaría de San Juan'
    assert.equal(esSucesoNuevo('seguimiento_judicial', t), false, 'si el modelo dice seguimiento, no crea')
    assert.equal(esSucesoNuevo('suceso', t), true, 'si el modelo dice suceso, la regla no lo anula')
    assert.equal(esSucesoNuevo('suceso', 'Imputaron a un hombre por el homicidio de un joven en Rosario'), true, 'primera nota del mismo día')
  })

  test('"pedidos de condena" de un choque mortal es seguimiento', () => {
    const t = 'Tránsito mortal: pedidos de condena para un automovilista'
    assert.equal(detectarTipoNotaPorTexto(t), 'seguimiento_judicial')
  })

  test('un aniversario se detecta aunque el modelo lo marque como suceso', () => {
    assert.equal(detectarTipoNotaPorTexto('A diez años del crimen de Blas Correas, familiares marcharon'), 'aniversario')
    assert.equal(esSucesoNuevo('suceso', 'A 10 años del crimen de su hijo, la familia pidió justicia'), false)
    assert.equal(esSucesoNuevo(null, 'Un año del asesinato del joven en Lomas: homenaje en la plaza'), false)
  })

  test('los sucesos nuevos siguen pasando', () => {
    const sucesos = [
      'Horror en Tucumán: entró de madrugada a la casa de su ex pareja para matarla',
      'Horror en Santa Fe: investigan si un hombre mató a su pareja frente a su hermano',
      'Horror en Córdoba: encontraron a un hombre calcinado',
      'Muerte en el Observatorio de La Plata: el relato de un amigo',
      'Detuvieron en City Bell al hijo de una mujer de 87 años que murió en estado de abandono',
      'Quién era “Mayonesa”, el prófugo acusado de tres homicidios',
    ]
    for (const t of sucesos) assert.equal(esSucesoNuevo('suceso', t), true, t)
  })

  test('una detención o un homicidio solos no cuentan como seguimiento', () => {
    assert.equal(esSucesoNuevo('suceso', 'Detuvieron al sospechoso del homicidio de un joven en Rosario'), true)
  })
})

describe('esSucesoNuevo sin señal clara', () => {
  test('sin tipo del modelo y sin señal de texto: suceso (no perder casos por un campo ausente)', () => {
    assert.equal(esSucesoNuevo(null, 'Mataron a un joven en Rosario'), true)
  })

  test('el modelo dice seguimiento aunque el texto no lo diga: no crea', () => {
    assert.equal(esSucesoNuevo('seguimiento_judicial', 'Un joven murió en Rosario'), false)
  })

  test('el modelo dice opinión: no crea', () => {
    assert.equal(esSucesoNuevo('opinion', 'Un análisis sobre la inseguridad en Rosario'), false)
  })
})

describe('tipoNotaValido', () => {
  test('acepta los cuatro valores y rechaza el resto', () => {
    assert.equal(tipoNotaValido('aniversario'), 'aniversario')
    assert.equal(tipoNotaValido('Suceso'), null)
    assert.equal(tipoNotaValido(1), null)
    assert.equal(tipoNotaValido(undefined), null)
  })
})

describe('validarExtraccion acepta tipo_nota', () => {
  const base = {
    esHechoDelictivo: true, snic_codigo: 1, provincia: 'Santa Fe', localidad: 'Rosario',
    fecha_hecho: '2026-11-18', confianzaExtraccion: 90, resumen_hecho: 'Un hecho',
  }
  test('lee tipo_nota cuando viene', () => {
    const r = validarExtraccion({ ...base, tipo_nota: 'seguimiento_judicial' })
    assert.equal(r.ok, true)
    if (r.ok) assert.equal(r.valor.tipoNota, 'seguimiento_judicial')
  })
  test('sin tipo_nota o inválido: null, sin invalidar la extracción', () => {
    for (const extra of [{}, { tipo_nota: 'otra cosa' }]) {
      const r = validarExtraccion({ ...base, ...extra })
      assert.equal(r.ok, true)
      if (r.ok) assert.equal(r.valor.tipoNota, null)
    }
  })
})

describe('falsos positivos de la regla determinista', () => {
  test('"recordaron" y "opinión pública" no bastan para descartar un suceso', () => {
    assert.equal(esSucesoNuevo('suceso', 'Los vecinos recordaron al joven asesinado en Rosario'), true)
    assert.equal(esSucesoNuevo('suceso', 'Crimen en Rosario: la opinión pública pidió más seguridad tras el ataque'), true)
  })
})

describe('falsos positivos encontrados en la revisión adversarial', () => {
  test('"condenaron el crimen" (la comunidad condena el hecho) sigue siendo suceso', () => {
    assert.equal(esSucesoNuevo('suceso', 'Vecinos condenaron el crimen de un joven de 22 años en Rosario'), true)
    assert.equal(esSucesoNuevo('suceso', 'La Municipalidad condenó el asesinato de la docente en Moreno'), true)
    assert.equal(esSucesoNuevo('suceso', 'La comunidad condena el homicidio y pide justicia'), true)
  })

  test('una condena judicial con pena sí descarta', () => {
    assert.equal(esSucesoNuevo('suceso', 'Condenaron a prisión perpetua al asesino de la joven de Rosario'), false)
    assert.equal(esSucesoNuevo('suceso', 'Condenado a 15 años de prisión por el homicidio de su pareja'), false)
  })

  test('"a un año de su salida de prisión" no es aniversario', () => {
    assert.equal(esSucesoNuevo('suceso', 'Mataron a un hombre a un año de su salida de prisión'), true)
  })

  test('un hallazgo de un crimen de hace años sigue siendo suceso', () => {
    assert.equal(esSucesoNuevo('suceso', 'Descubrieron, a 3 años del crimen, el cuerpo de la víctima en un campo de Moreno'), true)
  })

  test('un aniversario real sigue descartando', () => {
    assert.equal(esSucesoNuevo('suceso', 'A diez años del crimen de Blas Correas, familiares marcharon'), false)
  })
})

describe('imputación y sentencias sin falsos positivos del revisor', () => {
  test('"sentencia" a secas no descarta; "dictó sentencia" sí', () => {
    assert.equal(esSucesoNuevo('suceso', 'Mataron a una mujer en Lomas: la familia pidió justicia y la sentencia del vecino'), true)
    assert.equal(esSucesoNuevo('suceso', 'El tribunal dictó sentencia por el crimen de la joven de Lomas'), false)
  })
})

describe('falsos positivos confirmados por la verificación del 19/11', () => {
  test('una nota de crimen nuevo con pedido de perpetua sigue siendo suceso', () => {
    assert.equal(esSucesoNuevo('suceso', 'Mató a su pareja en Tucumán y se enfrenta a prisión perpetua'), true)
    assert.equal(esSucesoNuevo('suceso', 'Femicidio en Tucumán: el fiscal pidió perpetua para el acusado'), true)
  })

  test('una confirmación de prisión preventiva no es sentencia firme', () => {
    assert.equal(esSucesoNuevo('suceso', 'Un nene de 9 años murió tras ser atacado por su padre: el juez dejó firme la prisión'), true)
    assert.equal(esSucesoNuevo('suceso', 'Un hombre fue asesinado a balazos en Rosario; el juez dejó firme la prisión preventiva'), true)
  })

  test('"dejó firme la perpetua" sigue siendo sentencia', () => {
    assert.equal(esSucesoNuevo('suceso', 'La Corte dejó firme la perpetua para un hombre que apuñaló a su expareja'), false)
  })

  test('un homenaje de vecinos a una víctima reciente sigue siendo suceso', () => {
    assert.equal(esSucesoNuevo('suceso', 'Femicidio en Mendoza: familiares y amigos realizaron un homenaje a la víctima'), true)
    assert.equal(esSucesoNuevo('suceso', 'Asesinaron a un joven en Rosario; vecinos hicieron un homenaje'), true)
  })

  test('"absolvieron" y "absolución" son judiciales', () => {
    assert.equal(esSucesoNuevo('suceso', 'El tribunal absolvieron al acusado del crimen del joven de Lomas'), false)
    assert.equal(esSucesoNuevo('suceso', 'Pidió la absolución del acusado por el homicidio'), false)
  })
})
