import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  decidir, esBalance, evidenciaReal, modelosLectores, validarLectura,
  type Lectura, type NotaDelCaso,
} from '../../src/lib/pipeline/clasificador'

const notas: NotaDelCaso[] = [{
  medio: 'Diario',
  titulo: 'Mató a su expareja en Berisso',
  texto: 'La mujer, de 34 años, había denunciado a su “expareja” por violencia de género. El hombre fue detenido.',
}]

const lectura = (cambios: Partial<Lectura> = {}): Lectura => ({
  hechoPuntual: 'si', mismoHecho: 'si', murio: 'si', intencional: 'si', victimaMujerOTrans: 'si', acusadoVaron: 'si',
  categoria: 'femicidio',
  evidencia: 'había denunciado a su expareja por violencia de genero',
  confianza: 90,
  ...cambios,
})
const resultado = (a: Partial<Lectura>, b: Partial<Lectura>) => decidir(lectura(a), lectura(b), notas)

describe('decidir', () => {
  const categoria = (d: ReturnType<typeof decidir>) => (d.resultado === 'homicidio' ? d.categoria : d.resultado)

  test('confirma el femicidio solo si las dos lecturas coinciden; si no, es homicidio', () => {
    const d = decidir(lectura(), lectura({ confianza: 85 }), notas)
    assert.deepEqual([d.resultado, d.resultado === 'homicidio' && d.categoria, d.confianza], ['homicidio', 'femicidio', 85])
    assert.equal(categoria(resultado({}, { categoria: 'homicidio_doloso' })), 'homicidio_doloso')
  })

  test('no hay femicidio si la víctima no es mujer o trans', () => {
    assert.equal(categoria(resultado({ victimaMujerOTrans: 'no' }, { victimaMujerOTrans: 'no_se_sabe' })), 'homicidio_doloso')
  })

  test('si la acusada es una mujer es homicidio, no femicidio', () => {
    const d = resultado({ acusadoVaron: 'no' }, { acusadoVaron: 'no', categoria: 'homicidio_doloso' })
    assert.equal(d.resultado === 'homicidio' && d.categoria, 'homicidio_doloso')
    // Las lecturas no coinciden en quién es el acusado: homicidio, sin afirmar que es femicidio.
    assert.equal(categoria(resultado({ acusadoVaron: 'no' }, { acusadoVaron: 'si' })), 'homicidio_doloso')
    // Sin acusado identificado puede ser femicidio igual.
    const sinAcusado = resultado({ acusadoVaron: 'no_se_sabe' }, { acusadoVaron: 'no_se_sabe' })
    assert.equal(sinAcusado.resultado === 'homicidio' && sinAcusado.categoria, 'femicidio')
  })

  test('un caso con notas de dos víctimas distintas queda en duda', () => {
    const dos = [...notas, { medio: 'Otro', titulo: 'Investigan la caída de una joven', texto: '' }]
    assert.equal(decidir(lectura({ mismoHecho: 'no' }), lectura({ mismoHecho: 'no' }), dos).resultado, 'en_duda')
    // Una sola alarma no alcanza: dejaba en duda homicidios claros.
    assert.equal(decidir(lectura({ mismoHecho: 'no' }), lectura(), dos).resultado, 'homicidio')
    assert.equal(decidir(lectura(), lectura(), dos).resultado, 'homicidio')
  })

  test('una frase inventada o una lectura que falta dejan el caso en duda', () => {
    assert.equal(resultado({ evidencia: 'la mató con un arma de fuego' }, {}).resultado, 'en_duda')
    assert.equal(decidir(lectura(), null, notas).resultado, 'en_duda')
  })

  test('la confianza no pesa más que dos respuestas iguales', () => {
    assert.equal(categoria(resultado({ confianza: 68 }, { confianza: 78 })), 'femicidio')
    assert.equal(resultado({ intencional: 'no', confianza: 10 }, { intencional: 'no', confianza: 40 }).resultado, 'no_es_homicidio')
  })

  test('si coinciden en el homicidio pero no en el motivo, se confirma sin motivo', () => {
    const d = resultado({ categoria: 'homicidio_en_ocasion_de_robo' }, { categoria: 'homicidio_vinculado_al_narcotrafico' })
    assert.equal(d.resultado === 'homicidio' && d.categoria, 'homicidio_doloso')
  })

  test('quien murió robando no se confunde con una víctima', () => {
    const agresor = { categoria: 'muerte_de_presunto_agresor' } as const
    assert.equal(resultado(agresor, { categoria: 'homicidio_doloso' }).resultado, 'en_duda')
    const d = resultado(agresor, agresor)
    assert.equal(d.resultado === 'homicidio' && d.categoria, 'muerte_de_presunto_agresor')
  })

  test('descarta accidentes y estadísticas solo cuando las dos lecturas lo dicen', () => {
    assert.equal(resultado({ intencional: 'no' }, { intencional: 'no' }).resultado, 'no_es_homicidio')
    assert.equal(resultado({ hechoPuntual: 'no' }, { hechoPuntual: 'no' }).resultado, 'no_es_homicidio')
    assert.equal(resultado({ intencional: 'no' }, {}).resultado, 'en_duda')
    assert.equal(resultado({ intencional: 'no_se_sabe' }, { intencional: 'no_se_sabe' }).resultado, 'en_duda')
  })

  test('un herido es tentativa', () => {
    assert.equal(resultado({ murio: 'no' }, { murio: 'no' }).resultado, 'tentativa')
  })
})

test('evidenciaReal ignora tildes y comillas pero no acepta frases sueltas', () => {
  assert.equal(evidenciaReal('denunciado a su expareja por violencia', notas), true)
  assert.equal(evidenciaReal('su expareja', notas), false)
  // Una palabra cambiada al copiar se admite; una frase inventada, no.
  assert.equal(evidenciaReal('La joven, de 34 años, había denunciado a su expareja por violencia de género', notas), true)
  assert.equal(evidenciaReal('La mujer fue asesinada a tiros por un sicario en su casa', notas), false)
})

test('validarLectura rechaza valores fuera de la lista', () => {
  const base = {
    hecho_puntual: 'si', mismo_hecho: 'si', murio: 'si', intencional: 'si', victima_mujer_o_trans: 'no', acusado_varon: 'si',
    categoria: 'homicidio_doloso', evidencia: 'texto', confianza: 90,
  }
  assert.equal(validarLectura(base).ok, true)
  assert.equal(validarLectura({ ...base, categoria: 'accidente' }).ok, false)
  // Sin homicidio no hay categoría que elegir: los modelos la dejan vacía.
  assert.equal(validarLectura({ ...base, intencional: 'no', categoria: null }).ok, true)
  assert.equal(validarLectura({ ...base, murio: true }).ok, false)
  assert.equal(validarLectura({ ...base, confianza: 900 }).ok, false)
})

test('las dos lecturas nunca usan el mismo modelo', () => {
  const [a, b] = modelosLectores()
  assert.notEqual(a.modelo, b.modelo)
})

test('una nota que hace un balance de varios casos no es un caso', () => {
  const con = (titulo: string) => [{ medio: 'Diario', titulo, texto: '' }]
  assert.equal(esBalance(con('De los 11 femicidios seguidos de suicidio en la provincia, cuatro ocurrieron en Santa Fe')), true)
  assert.equal(esBalance(con('Femicidio en Entre Ríos: asesinaron a puñaladas a una mujer de 34 años')), false)
  assert.equal(esBalance([...con('Hubo 11 femicidios'), ...con('Mató a su expareja')]), false)
})
