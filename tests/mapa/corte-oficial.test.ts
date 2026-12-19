import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { parquetReadObjects } from 'hyparquet'
import { estadisticas, getTendencias, opcionesSAT, principales, tipos } from '../../src/lib/mapa/corte-oficial'
import ids from '../../src/lib/mapa/ids-snic.json'
import densidad from '../../public/data/h3-2025.json'

const sumar = (datos: Awaited<ReturnType<typeof estadisticas>>) => [
  datos.provincias.reduce((n, p) => n + p.totalHechos, 0),
  datos.provincias.reduce((n, p) => n + (p.totalVictimas ?? 0), 0),
]

test('SNIC 2025 no duplica categorías y mantiene los faltantes de víctimas', async () => {
  const datos = await estadisticas(2025, 'snic')
  assert.equal(datos.provincias.length, 24)
  assert.equal(datos.aniosDisponibles.at(-1), 2025)
  assert.deepEqual(sumar(datos), [1954024, 448583])
  assert.ok(datos.provincias.every(p => p.victimasParcial))
  const catalogo = await tipos(2025)
  assert.equal(catalogo.length, 66)
  assert.ok(catalogo.every(t => !catalogo.some(h => h.codigoSnic.startsWith(t.codigoSnic + '_'))))
  const robos = await estadisticas(2025, 'snic', ids['15'])
  assert.equal(robos.provincias.length, 24)
  assert.ok(robos.provincias.every(p => p.totalVictimas === null))
  assert.ok((await principales(2025, '78')).some(d => d.victimas === null))
})

test('homicidios dolosos en 2025 coinciden en las 24 jurisdicciones', async () => {
  const snic = await estadisticas(2025, 'snic', ids['1'])
  const sat = await estadisticas(2025, 'sat')
  assert.deepEqual(sumar(snic), [1613, 1676])
  assert.equal(sat.provincias.length, 24)
  assert.equal(sat.aniosDisponibles.at(-1), 2025)
  const porProvincia = (datos: typeof sat) => Object.fromEntries(
    datos.provincias.map(p => [p.provinciaId, [p.totalHechos, p.totalVictimas]]))
  assert.deepEqual(porProvincia(sat), porProvincia(snic))
})

test('SAT filtra por víctima y cuenta hechos distintos, incluso con varias víctimas', async () => {
  assert.deepEqual(sumar(await estadisticas(2025, 'sat', undefined, { arma: 'Arma de fuego' })), [816, 860])
  assert.deepEqual(sumar(await estadisticas(2025, 'sat', undefined, { sexo: 'Femenino' })), [268, 279])
  const opciones = await opcionesSAT(2025)
  for (const clave of ['sexo', 'arma', 'vinculo', 'lugar']) {
    assert.equal(opciones[clave].reduce((n, o) => n + o.total, 0), 1676)
  }
  assert.equal(opciones.femicidio.find(o => o.valor === 'Si')?.total, 29)
})

test('SNIC rectificado y SAT histórico se conservan como series distintas', async () => {
  for (const [anio, hechos, victimas, satH, satV] of [
    [2022, 1887, 1957, 1888, 1958], [2023, 1997, 2048, 1996, 2047], [2024, 1737, 1805, 1734, 1802],
  ]) {
    assert.deepEqual(sumar(await estadisticas(anio, 'snic', ids['1'])), [hechos, victimas])
    assert.deepEqual(sumar(await estadisticas(anio, 'sat')), [satH, satV])
  }
  for (const [anio, provincia, victimas] of [
    [2022, '50', 67], [2023, '50', 65], [2023, '82', 399], [2023, '90', 82],
    [2024, '02', 81], [2024, '18', 33], [2024, '82', 179], [2025, '78', 15],
  ] as const) {
    const datos = await getTendencias('1', provincia)
    assert.equal(datos?.serie.find(r => r.anio === anio)?.victimas, victimas)
  }
})

test('H3 2025 solo cubre hechos ubicables y el microdato no revela coordenadas ni identificadores de origen', async () => {
  const file = Uint8Array.from(await readFile('public/data/hechos_sat.parquet')).buffer
  const filas = (await parquetReadObjects({ file })).filter(r => r.anio === 2025)
  assert.equal(filas.length, 1676)
  assert.equal(new Set(filas.map(f => f.grupo).filter(g => g !== null)).size, 58)
  assert.ok(filas.every(r => r.latitud === null && r.longitud === null && !('id_hecho' in r) && !('tipo_persona_id' in r)))
  const celdas = Object.values(densidad)
  assert.equal(celdas.reduce((n, [h]) => n + h, 0), 1319)
  assert.equal(celdas.reduce((n, [, v]) => n + v, 0), 1369)
})

test('el total 2016 incluye el código 29 una vez y permite consultar su desglose parcial', async () => {
  assert.equal(sumar(await estadisticas(2016, 'snic'))[0], 1591869)
  assert.equal(sumar(await estadisticas(2016, 'snic', ids['29']))[0], 34504)
  assert.equal((await estadisticas(2016, 'snic', ids['29_8'])).provincias.length, 4)
})

test('los totales históricos de homicidios coinciden entre ambas fuentes hasta 2021', async () => {
  for (let anio = 2017; anio <= 2021; anio++) {
    const snic = await estadisticas(anio, 'snic', ids['1'])
    const sat = await estadisticas(anio, 'sat')
    assert.deepEqual(sumar(snic), sumar(sat))
  }
})
