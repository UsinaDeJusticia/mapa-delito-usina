import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { bajarPagina, comoSnapshot, enlacesDeSeccion, extraerNota } from '../../src/lib/pipeline/lectura-directa'

const url = 'https://www.diario.com.ar/policiales/'
const html = (cuerpo: string, tipo = 'text/html; charset=utf-8') => new Response(cuerpo, { headers: { 'content-type': tipo } })

describe('bajarPagina', () => {
  test('sigue una redirección y devuelve la dirección final', async () => {
    const pedir = (async (u: string) => u.endsWith('/policiales/')
      ? new Response(null, { status: 301, headers: { location: '/sucesos/' } })
      : html('<p>hola</p>')) as unknown as typeof fetch
    assert.equal((await bajarPagina(url, pedir)).url, 'https://www.diario.com.ar/sucesos/')
  })

  test('no sigue una redirección a la red interna', async () => {
    let pedidos = 0
    const pedir = (async () => {
      pedidos++
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/' } })
    }) as unknown as typeof fetch
    await assert.rejects(bajarPagina(url, pedir))
    assert.equal(pedidos, 1)
  })

  test('falla con un error HTTP o si no es una página', async () => {
    await assert.rejects(bajarPagina(url, (async () => new Response('', { status: 403 })) as typeof fetch), /403/)
    await assert.rejects(bajarPagina(url, (async () => html('{}', 'application/json')) as typeof fetch), /no es una página/)
  })

  test('respeta el juego de caracteres que declara la página', async () => {
    const cuerpo = Buffer.from('<meta charset="iso-8859-1"><p>Asesinó</p>', 'latin1')
    const pagina = await bajarPagina(url, (async () => new Response(cuerpo, { headers: { 'content-type': 'text/html' } })) as typeof fetch)
    assert.match(pagina.html, /Asesinó/)
  })
})

describe('enlacesDeSeccion', () => {
  const enlaces = enlacesDeSeccion({
    url,
    html: `
      <a href="/politica">Política</a>
      <a href="/nota/crimen-en-el-centro-1#comentarios">Un hombre fue asesinado en pleno centro</a>
      <a href="/nota/crimen-en-el-centro-1">Un hombre fue asesinado en pleno centro</a>
      <a href="https://publicidad.com/oferta-increible">Comprá ahora con un descuento increíble</a>
      <a href="http://127.0.0.1/administracion">Un título suficientemente largo para entrar</a>
      <article><a href="/nota/foto-sin-texto-22"><img src="x.jpg"></a><h2>Hallaron sin vida a una mujer en su casa</h2></article>`,
  })

  test('se queda con las notas del propio diario, sin repetir', () => {
    assert.deepEqual(enlaces, [
      { url: 'https://www.diario.com.ar/nota/crimen-en-el-centro-1', titulo: 'Un hombre fue asesinado en pleno centro' },
      { url: 'https://www.diario.com.ar/nota/foto-sin-texto-22', titulo: 'Hallaron sin vida a una mujer en su casa' },
    ])
  })

  test('la lista usa los mismos refs que un snapshot del navegador', () => {
    assert.equal(comoSnapshot(enlaces).split('\n')[1], '- link "Hallaron sin vida a una mujer en su casa" [ref=e2]')
  })
})

describe('extraerNota', () => {
  const parrafo = 'La víctima fue identificada por la familia y la fiscalía abrió una investigación. '.repeat(3)

  test('toma el cuerpo, el título y la fecha, sin el menú', () => {
    const nota = extraerNota({ url, html: `
      <meta property="og:title" content="Crimen en el centro">
      <meta property="article:published_time" content="2026-12-28T10:00:00-03:00">
      <nav><p>${'Menú del sitio con muchas secciones. '.repeat(20)}</p></nav>
      <article><p>${parrafo}</p><p>${parrafo}</p></article>` })
    assert.equal(nota.titulo, 'Crimen en el centro')
    assert.equal(nota.publicada, '2026-12-28T10:00:00-03:00')
    assert.match(nota.texto, /La víctima/)
    assert.doesNotMatch(nota.texto, /Menú/)
  })

  test('usa los datos estructurados si el cuerpo visible no está', () => {
    const datos = JSON.stringify({ '@type': 'NewsArticle', datePublished: '2026-12-27', articleBody: parrafo })
    const nota = extraerNota({ url, html: `<h1>Título</h1><script type="application/ld+json">${datos}</script>` })
    assert.equal(nota.texto, parrafo.trim())
    assert.equal(nota.publicada, '2026-12-27')
  })

  test('una página sin texto da texto vacío, no un error', () => {
    assert.equal(extraerNota({ url, html: '<div id="app"></div>' }).texto, '')
  })
})
