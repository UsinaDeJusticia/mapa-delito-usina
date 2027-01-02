/**
 * Ubica y clasifica los casos ya cargados, sin recorrer los medios. La corrida
 * diaria hace lo mismo al terminar; esto sirve para probar o ponerse al día.
 *
 *   npm run pipeline:clasificar -- --dry-run
 *   npm run pipeline:clasificar -- --max=200
 */
import './cargar-env'
import { prisma } from '../../src/lib/mapa/queries'
import { mantenerCasos } from '../../src/lib/pipeline/mantenimiento'

const max = Number(process.argv.find(a => a.startsWith('--max='))?.slice(6)) || 40

mantenerCasos(prisma, {
  dryRun: process.argv.includes('--dry-run'),
  log: (emoji, mensaje) => console.log(emoji, mensaje),
  maxCasos: max,
  maxMinutos: 120,
}).finally(() => prisma.$disconnect())
