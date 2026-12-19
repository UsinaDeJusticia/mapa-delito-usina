import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { abrirCorte } from './lector-corte'

export const { estadisticas, opcionesSAT, principales, tipos, getTendencias } =
  abrirCorte(async nombre => {
    const bytes = await readFile(path.join(process.cwd(), 'public/data', nombre + '.parquet'))
    return Uint8Array.from(bytes).buffer
  })
