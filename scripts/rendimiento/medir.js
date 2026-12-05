// Medición de rendimiento reproducible: misma metodología antes y después.
// Uso: node medir.js <base-url> <salida.json> [repeticiones]
const { chromium } = require('playwright')
const fs = require('fs')

const BASE = process.argv[2] || 'http://127.0.0.1:3100'
const SALIDA = process.argv[3] || 'medicion.json'
const REPS = Number(process.argv[4] || 5)
const PAGINAS = ['/', '/metodologia', '/mapa-del-delito', '/dashboard', '/admin/login']
const PERFILES = {
  escritorio: { viewport: { width: 1350, height: 940 }, mobile: false, red: null, cpu: 1 },
  // Lighthouse "Slow 4G" + CPU 4x: el caso que el pedido llama conexión lenta
  movil: { viewport: { width: 390, height: 844 }, mobile: true, cpu: 4,
    red: { latency: 150, downloadThroughput: 1638.4 * 1024 / 8, uploadThroughput: 750 * 1024 / 8, offline: false } },
}

const INIT = `
(() => {
  window.__m = { lcp: 0, cls: 0, fcp: 0 }
  try {
    new PerformanceObserver(l => { for (const e of l.getEntries()) window.__m.lcp = Math.max(window.__m.lcp, e.startTime) })
      .observe({ type: 'largest-contentful-paint', buffered: true })
  } catch (e) {}
  try {
    new PerformanceObserver(l => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__m.cls += e.value })
      .observe({ type: 'layout-shift', buffered: true })
  } catch (e) {}
  try {
    new PerformanceObserver(l => { for (const e of l.getEntries()) if (e.name === 'first-contentful-paint') window.__m.fcp = e.startTime })
      .observe({ type: 'paint', buffered: true })
  } catch (e) {}
})()`

const mediana = xs => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)] }

async function unaMedicion(browser, url, perfil) {
  const ctx = await browser.newContext({
    viewport: perfil.viewport, isMobile: perfil.mobile, hasTouch: perfil.mobile,
    serviceWorkers: 'block', bypassCSP: false,
  })
  const page = await ctx.newPage()
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
  if (perfil.red) await cdp.send('Network.emulateNetworkConditions', perfil.red)
  if (perfil.cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: perfil.cpu })
  await page.addInitScript(INIT)

  // Bytes reales transferidos (comprimidos) y tipo, desde el protocolo CDP.
  const porId = {}
  const recursos = []
  const fallidos = []
  cdp.on('Network.responseReceived', e => { porId[e.requestId] = { url: e.response.url, tipo: e.type, status: e.response.status, len: 0 } })
  cdp.on('Network.loadingFinished', e => {
    const r = porId[e.requestId]
    if (r) { r.len = e.encodedDataLength; recursos.push(r) }
  })
  cdp.on('Network.loadingFailed', e => { if (porId[e.requestId]) fallidos.push(porId[e.requestId].url) })

  const t0 = Date.now()
  await page.goto(BASE + url, { waitUntil: 'load', timeout: 120000 }).catch(() => {})
  await page.waitForTimeout(3000) // dejar terminar LCP/CLS tardíos
  const m = await page.evaluate(() => {
    const nav = performance.getEntriesByType('navigation')[0]
    return {
      ttfb: nav ? nav.responseStart : null,
      domContentLoaded: nav ? nav.domContentLoadedEventEnd : null,
      load: nav ? nav.loadEventEnd : null,
      fcp: window.__m.fcp, lcp: window.__m.lcp, cls: window.__m.cls,
      nodos: document.getElementsByTagName('*').length,
    }
  })
  await ctx.close()

  const porTipo = {}
  for (const r of recursos) {
    const t = r.tipo
    porTipo[t] = porTipo[t] || { n: 0, bytes: 0 }
    porTipo[t].n++; porTipo[t].bytes += r.len
  }
  const totalBytes = recursos.reduce((a, r) => a + r.len, 0)
  const js = recursos.filter(r => r.tipo === 'Script' && r.url.startsWith(BASE))
  return {
    ...m, reloj: Date.now() - t0, solicitudes: recursos.length,
    jsPropioBytes: js.reduce((a, r) => a + r.len, 0), jsPropioArchivos: js.length,
    porTipo, fallidos: fallidos.length, totalBytes,
  }
}

;(async () => {
  const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome', args: ['--no-sandbox'] })
  const out = { base: BASE, fecha: new Date().toISOString(), reps: REPS, resultados: {} }
  for (const [pn, perfil] of Object.entries(PERFILES)) {
    for (const url of PAGINAS) {
      const corridas = []
      for (let i = 0; i < REPS; i++) corridas.push(await unaMedicion(browser, url, perfil))
      const med = k => mediana(corridas.map(c => c[k] ?? 0))
      out.resultados[`${pn} ${url}`] = {
        ttfb: med('ttfb'), fcp: med('fcp'), lcp: med('lcp'), cls: med('cls'),
        load: med('load'), solicitudes: med('solicitudes'), jsPropioBytes: med('jsPropioBytes'), totalBytes: med('totalBytes'),
        jsPropioArchivos: med('jsPropioArchivos'), nodos: med('nodos'),
        fallidos: med('fallidos'), porTipo: corridas[Math.floor(REPS / 2)].porTipo,
      }
      const r = out.resultados[`${pn} ${url}`]
      console.log(`${pn.padEnd(10)} ${url.padEnd(16)} TTFB ${Math.round(r.ttfb)}ms  FCP ${Math.round(r.fcp)}ms  LCP ${Math.round(r.lcp)}ms  CLS ${r.cls.toFixed(3)}  load ${Math.round(r.load)}ms  req ${r.solicitudes}  JS ${(r.jsPropioBytes / 1024).toFixed(0)}KB  total ${(r.totalBytes / 1024).toFixed(0)}KB`)
    }
  }
  await browser.close()
  fs.writeFileSync(SALIDA, JSON.stringify(out, null, 2))
  console.log('guardado', SALIDA)
})().catch(e => { console.error(e); process.exit(1) })
