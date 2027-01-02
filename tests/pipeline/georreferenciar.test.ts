import { test } from 'node:test'
import assert from 'node:assert/strict'
import { crearGeorreferenciador, partirLugar } from '../../src/lib/pipeline/georreferenciar'
import { separarPuntos } from '../../src/lib/mapa/separar-puntos'

const lugar = (nombre: string, lat: number, departamento?: string) => ({
  nombre, centroide: { lat, lon: -58 }, departamento: { nombre: departamento },
})

/** Georef de mentira: responde según "recurso:nombre". */
function conDatos(datos: Record<string, unknown[]>, caido = false) {
  return crearGeorreferenciador(async ruta => {
    const [recurso, consulta] = ruta.split('?')
    const nombre = new URLSearchParams(consulta).get('nombre')
    if (recurso === 'provincias') return { provincias: [{ id: '06', ...lugar('Buenos Aires', -36) }] }
    return caido ? null : { [recurso]: datos[`${recurso}:${nombre}`] ?? [] }
  })
}

test('una localidad ya no cae en el centro de la provincia', async () => {
  const geo = await conDatos({ 'localidades:González Catán': [lugar('González Catán', -34.7, 'La Matanza')] })('Buenos Aires', 'González Catán')
  assert.deepEqual([geo?.precision, geo?.latitud, geo?.lugar], ['georef:localidad', -34.7, 'González Catán'])
})

test('entre dos lugares con el mismo nombre decide el partido que da la nota', async () => {
  const datos = { 'localidades:San Justo': [lugar('San Justo', -37, 'Ayacucho'), lugar('San Justo', -34.6, 'La Matanza')] }
  assert.equal((await conDatos(datos)('Buenos Aires', 'San Justo, La Matanza'))?.latitud, -34.6)
  assert.equal((await conDatos(datos)('Buenos Aires', 'San Justo'))?.precision, 'georef:provincia')
})

test('no acepta un nombre parecido: Jovita no es La Joyita', async () => {
  const geo = await conDatos({ 'asentamientos:Jovita': [lugar('La Joyita', -32, 'Calamuchita')] })('Buenos Aires', 'Jovita')
  assert.equal(geo?.precision, 'georef:provincia')
})

test('si no conoce el barrio usa el partido, y si Georef se cae queda en la provincia', async () => {
  const datos = { 'departamentos:Moreno': [lugar('Moreno', -34.6)] }
  assert.equal((await conDatos(datos)('Buenos Aires', 'Barrio Nuevo, Moreno'))?.precision, 'georef:departamento')
  assert.equal((await conDatos({}, true)('Buenos Aires', 'Moreno'))?.precision, 'georef:provincia')
})

test('partirLugar separa la referencia', () => {
  assert.deepEqual(partirLugar('Villa Elisa (partido de La Plata)'), { nombre: 'Villa Elisa', referencias: ['La Plata'] })
  assert.equal(partirLugar('Ciudad de Mendoza').nombre, 'Mendoza')
  assert.equal(partirLugar('Ciudad Evita, La Matanza').nombre, 'Ciudad Evita')
})

test('separarPuntos abre los casos del mismo lugar sin mover el primero', () => {
  const p = { latitud: -34, longitud: -58 }
  const separados = separarPuntos([p, p, p, { latitud: -30, longitud: -60 }])
  assert.deepEqual(separados[0], p)
  assert.equal(new Set(separados.map(s => `${s.latitud},${s.longitud}`)).size, 4)
  assert.ok(separados.every((s, i) => i === 3 || Math.abs(s.latitud + 34) < 0.02))
})
