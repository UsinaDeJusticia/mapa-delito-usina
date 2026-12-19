# Mapa del Delito de Usina de Justicia · corte 2025

Revisión del 19 de diciembre de 2026 sobre [la versión anterior](https://github.com/UsinaDeJusticia/mapa-delito-usina/commit/4dfdd6822753404c3b7020615e4a5e3b1bedc472). Esta rama contiene datos y código para revisión. No requiere migraciones ni una conexión con la base de producción.

## Homicidios dolosos

El SNIC permite comparar los años. El SAT agrega información sobre cada víctima y las circunstancias del hecho. En 2025 ambas fuentes coinciden en las 24 jurisdicciones. Un hecho puede tener varias víctimas. Las dos series no se suman.

| Año | Hechos SNIC revisados | Víctimas SNIC anteriores | Víctimas SNIC revisadas | Víctimas del SAT en la rama | Víctimas en el CSV SAT actual |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2022 | 1.887 | 1.958 | 1.957 | 1.958 | 1.958 |
| 2023 | 1.997 | 2.047 | 2.048 | 2.047 | 2.049 |
| 2024 | 1.737 | 1.803 | 1.805 | 1.802 | 1.888 |
| 2025 | 1.613 | — | 1.676 | 1.676 | 1.676 |

Las siete correcciones del SNIC por jurisdicción fueron las siguientes.

| Año | Jurisdicción | Hechos anteriores → revisados | Víctimas anteriores → revisadas |
| --- | --- | ---: | ---: |
| 2022 | Mendoza | 67 → 66 | 68 → 67 |
| 2023 | Mendoza | 64 → 63 | 66 → 65 |
| 2023 | Santa Fe | 383 → 384 | 398 → 399 |
| 2023 | Tucumán | 80 → 81 | 81 → 82 |
| 2024 | CABA | 76 → 79 | 78 → 81 |
| 2024 | Corrientes | 32 → 31 | 35 → 33 |
| 2024 | Santa Fe | 169 → 170 | 178 → 179 |

El SAT descargado presenta una víctima adicional en Mendoza tanto en 2022 como en 2023 frente al SNIC revisado. En 2024 contiene 1.817 hechos y 1.888 víctimas. La diferencia de 83 víctimas respecto del SNIC se concentra en CABA (+78), Corrientes (+2), Chubut (+1) y Salta (+2). Esa diferencia entre archivos no permite inferir la causa ni identificar registros que haya que borrar. Se conserva el SAT del mapa hasta 2024, con un aviso en los tres años pendientes de conciliación. Para comparaciones, usar la serie SNIC.

## Resto de las categorías y cobertura

- El [detalle de las 514 filas rectificadas](discrepancias-2025.csv) compara el año, la jurisdicción y el código del delito en ambos cortes. Cambió una fila en 2022, 54 en 2023 y 459 en 2024. Las siete de homicidios están incluidas. Una celda vacía indica que la fuente no informa ese valor.
- Las 19.424 filas históricas de 2000–2021 coinciden con el archivo provincial. En [84 combinaciones de año y delito entre 2009 y 2013](diferencias-snic-2009-2013.csv), la suma de las jurisdicciones difiere de la tabla nacional. El mapa conserva los valores provinciales sin distribuir el saldo. Ninguna de estas diferencias corresponde a homicidios dolosos.
- En 2016 solo Chaco, La Pampa, Salta y Santiago del Estero informan subcategorías del código 29. Los subtotales no coinciden con sus totales. Se mantienen consultables y se excluyen de la suma general para evitar superposición con el código 29. El total pasa de 1.593.233 a 1.591.869 hechos. Esta corrección de cálculo es independiente de las 514 filas anteriores.
- En 2025 se suman 66 categorías sin superposición. Hay 1.954.024 hechos, incluidas contravenciones y suicidios. La suma parcial de 448.583 víctimas se limita a las categorías con información. No equivale a personas únicas.
- El SAT previo agrupa por hecho. En 2025 hay una fila por víctima. Un número interno vincula las víctimas de cada uno de los 58 hechos con más de una víctima. Los filtros se aplican antes de contar hechos distintos. En particular, 860 víctimas por arma de fuego corresponden a 816 hechos. Los filtros por características personales tienen distinta granularidad que en años anteriores.
- La clasificación textual de femicidios heredada detectó 29 menciones positivas en 2025 y dejó dos para revisión. No es un recuento oficial de femicidios. El mapa no las suma a los homicidios ni las descuenta del total.
- La capa H3 de 2025 usa celdas de resolución 4 a partir de radios censales. Incluye 1.319 hechos y 1.369 víctimas. Los 294 hechos y 307 víctimas sin ubicación suficiente se contabilizan en las provincias. Los archivos de 2025 omiten las coordenadas individuales y los identificadores originales. La densidad general se oculta cuando se aplican filtros.

## Fuentes y reproducción

El [informe nacional del SNIC 2025](https://cloud-snic.minseg.gob.ar/Informes/SNIC/Informe_SNIC_Nacional_2025.pdf) presenta las cifras nacionales y las rectificaciones históricas en el anexo final. Descargar los cuatro archivos del [Ministerio de Seguridad Nacional](https://www.argentina.gob.ar/seguridad/estadisticascriminales/bases-de-datos) a una carpeta externa y conservar los nombres originales.

- [snic-pais.csv](https://cloud-snic.minseg.gob.ar/Bases/SNIC/snic-pais.csv)
- [snic-provincias.csv](https://cloud-snic.minseg.gob.ar/Bases/SNIC/snic-provincias.csv)
- [snic-departamentos-anual.csv](https://cloud-snic.minseg.gob.ar/Bases/SNIC/snic-departamentos-anual.csv)
- [SAT-HD-BU.csv](https://cloud-snic.minseg.gob.ar/Bases/SAT/HD/SAT-HD-BU.csv)

Usar Python 3.11 o posterior, Node 24 y los archivos Parquet versionados en esta rama. El generador valida las cuatro huellas SHA-256, cruza las cifras provinciales con el país, contrasta los homicidios por departamento y verifica la cobertura del SAT. Por defecto compara los archivos regenerados byte por byte con los del repositorio.

```sh
npm ci
python -m pip install duckdb==2.0.1
python scripts/ingesta/corte_2025.py ../csv
npm test
npm run test:py
npm run typecheck
npm run lint
npm run build
```

Para regenerar los archivos locales después de una revisión, usar la opción `--escribir`. Si cambia una huella, revisar el contenido y las cifras antes de aceptar la nueva versión.

La API y el navegador usan el mismo lector de Parquet. Las noticias preliminares quedan separadas. El proceso manual de exportación desde Neon sigue utilizando el esquema anterior. Antes de aceptar una futura regeneración desde Neon, cotejar su cobertura y la columna de agrupación con los controles de esta rama. No se ejecutó ese proceso.
