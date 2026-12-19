"""Generador local del corte oficial. No abre conexiones a la base del sitio."""
import argparse
import csv
import hashlib
import json
import runpy
import subprocess
from collections import Counter, defaultdict
from pathlib import Path
from tempfile import TemporaryDirectory

import duckdb

ROOT = Path(__file__).resolve().parents[2]
DATOS = ROOT / "public/data"
IDS = json.loads((ROOT / "src/lib/mapa/ids-snic.json").read_text())
HUELLAS = {
    "snic-pais": "798a4fc05ef3df7e46b4e3db701873d880ea03b0d6a3e860a92a5bace043adcd",
    "snic-provincias": "2c201412af7315a350826c6bb978b810ff9be7fbafa3ff423279d489284bb166",
    "snic-departamentos-anual": "efa426a8a466803b44ee7dd755cd11c8ba728806a8feb159e36bbd1d14f3ca4c",
    "SAT-HD-BU": "11ab6bbb8929c0f3a1268c04204ed3a6321fb546d8e1efc6fe86b9113266d6d8",
}
HD = {2022: (1887, 1957), 2023: (1997, 2048), 2024: (1737, 1805), 2025: (1613, 1676)}
SAT_PREVIO = {2022: (1888, 1958), 2023: (1996, 2047), 2024: (1734, 1802)}


def exigir(ok, mensaje):
    if not ok:
        raise ValueError(mensaje)


def filas(carpeta, nombre):
    ruta = carpeta / (nombre + ".csv")
    with ruta.open("rb") as f:
        exigir(hashlib.file_digest(f, "sha256").hexdigest() == HUELLAS[nombre],
               f"Versión distinta en {ruta}. Auditar antes de actualizar la huella.")
    with ruta.open(encoding="latin1" if nombre == "snic-provincias" else "utf-8-sig", newline="") as f:
        sep = ";" if nombre in ("snic-provincias", "snic-departamentos-anual") else ","
        yield from csv.DictReader(f, delimiter=sep)


def cantidades(r):
    return int(r["cantidad_hechos"]), int(r["cantidad_victimas"]) if r["cantidad_victimas"] else None


def sumar(pares):
    hechos, victimas = zip(*pares)
    datos = [v for v in victimas if v is not None]
    return sum(hechos), sum(datos) if datos else None


def snic(carpeta, db):
    nacional = {(int(r["anio"]), r["codigo_delito_snic_id"]): cantidades(r)
                for r in filas(carpeta, "snic-pais") if int(r["anio"]) in HD}
    por_provincia = defaultdict(dict)
    historico = {}
    for r in filas(carpeta, "snic-provincias"):
        y, p, c = int(r["anio"]), r["provincia_id"], r["codigo_delito_snic_id"]
        if y < 2022:
            historico[y, p, c] = cantidades(r)
            continue
        exigir(c in IDS and c not in por_provincia[y, p], (y, p, c))
        valor = cantidades(r)
        # Los padres sin medición nacional de víctimas traen ceros de relleno.
        # Los desgloses también deben coincidir antes de excluir esos padres.
        if nacional[y, c][1] is None and valor[1] == 0 and c in ("21", "22", "28", "29"):
            valor = (valor[0], None)
        por_provincia[y, p][c] = valor
    homicidios = {k: v["1"] for k, v in por_provincia.items()}
    deptos = defaultdict(list)
    for r in filas(carpeta, "snic-departamentos-anual"):
        y = int(r["anio"])
        if y in HD and r["codigo_delito_snic_id"] == "1":
            deptos[y, r["provincia_id"]].append(cantidades(r))
    exigir({k: sumar(v) for k, v in deptos.items()} == homicidios, "Diferencia departamental")
    for (y, c), par in nacional.items():
        desglose = [v[c] for (a, _), v in por_provincia.items() if a == y]
        exigir(len(desglose) == 24 and sumar(desglose) == par, (y, c, par))
    exigir({y: nacional[y, "1"] for y in HD} == HD, "Cambió la serie de homicidios")

    db.execute("CREATE TABLE detalle AS SELECT * FROM snic_provincia_delito WHERE anio < 2022")
    # Para el histórico no se reemplazan valores. Se comparan las categorías
    # sin desgloses de cada año con la misma tabla provincial que usa 2025.
    # En 2016 sólo cuatro provincias desglosan el código 29 y sus cifras no
    # concilian. Mantener ambas consultas, pero sumar sólo el total del código.
    padres = {(y, p, c.split("_")[0]) for y, p, c in historico if "_" in c and y != 2016}
    esperado = {k: v for k, v in historico.items() if k not in padres}
    codigos = {uid: c for c, uid in IDS.items()}
    previo = {(y, p, codigos[uid]): (h, v) for y, p, uid, h, v in db.execute(
        "SELECT anio, provincia_id, tipo_delito_id, total_hechos, total_victimas FROM detalle"
    ).fetchall()}
    exigir(previo == esperado and len(previo) == 19424, "Revisar el histórico SNIC 2000–2021")
    homicidios.update({(y, p): v for (y, p, c), v in previo.items() if y >= 2017 and c == "1"})
    nombres = dict(db.execute("SELECT tipo_delito_id, arg_max(tipo_delito_nombre, anio) FROM snic_provincia_delito GROUP BY 1").fetchall())
    nombres[IDS["30"]] = "Contravenciones"
    nombres[IDS["32"]] = "Delitos contra el orden económico y financiero"
    provincias = dict(db.execute("SELECT DISTINCT provincia_id, provincia_nombre FROM snic_provincia_delito").fetchall())
    exigir(set(nombres) == set(IDS.values()) and len(IDS) == 72, "Revisar equivalencias del catálogo")
    registros = []
    for (y, p), delitos in por_provincia.items():
        for codigo, par in delitos.items():
            hijos = [v for c, v in delitos.items() if c.startswith(codigo + "_")]
            if hijos:
                exigir(sumar(hijos) == par, (y, p, codigo, par))
                continue
            uid = IDS[codigo]
            registros.append((p, provincias[p], y, uid, nombres[uid], *par))
    db.executemany("INSERT INTO detalle VALUES (?,?,?,?,?,?,?)", registros)
    subcategorias = [uid for c, uid in IDS.items() if c.startswith("29_")]
    db.execute("""
        CREATE TABLE totales AS
        SELECT provincia_id, provincia_nombre, anio, sum(total_hechos)::INT total_hechos,
               sum(total_victimas)::INT total_victimas, count(*) tipos_delito_count
        FROM detalle WHERE anio != 2016 OR tipo_delito_id NOT IN (SELECT unnest(?))
        GROUP BY ALL
    """, [subcategorias])
    exigir(db.execute("SELECT sum(total_hechos) FROM totales WHERE anio=2016").fetchone()[0]
           == 1591869, "Revisar desglose parcial de 2016")
    exigir(db.execute("SELECT sum(total_hechos) FROM totales WHERE anio=2025").fetchone()[0]
           == 1954024, "Total general SNIC distinto del informe 2025")
    return homicidios


def sat(carpeta, db, hd, salida):
    eventos = defaultdict(list)
    observados = defaultdict(Counter)
    personas = set()
    for r in filas(carpeta, "SAT-HD-BU"):
        if r["tipo_persona"] != "Víctima":
            continue
        y, p, hecho = int(r["anio"]), r["provincia_id"].zfill(2), r["id_hecho"]
        if y < 2017:
            continue
        clave = (y, r["tipo_persona_id"])
        exigir(hecho and clave not in personas, "Identificador SAT inválido o repetido")
        personas.add(clave)
        observados[y, p][hecho] += 1
        if y == 2025:
            eventos[hecho].append(r)

    for (y, p), conteo in sorted(observados.items()):
        par = (len(conteo), sum(conteo.values()))
        if par != hd[y, p]:
            print(f"{y} {p}: SNIC {hd[y,p]}, CSV SAT {par}")
            exigir(y in SAT_PREVIO, f"SAT {y} no conciliado")
    exigir(set(observados) == set(hd), "Faltan jurisdicciones SAT")
    # Hasta 2024 hay una fila por hecho. En 2025 hay una por víctima y
    # grupo permite contar una sola vez los hechos con varias víctimas.
    db.execute("""
        CREATE TABLE micro AS
        SELECT anio, provincia_id, provincia, latitud, longitud, cantidad_victimas,
               victima_sexo, medio_comision, femicidio, vinculo, lugar_hecho, NULL::INT grupo
        FROM hechos_sat WHERE anio < 2025
    """)
    db.execute("CREATE TABLE sat AS SELECT * FROM sat_provincia WHERE anio < 2025")
    sat_anterior = {(y, p): (h, v) for y, p, h, v in db.execute(
        "SELECT anio, provincia_id, total_hechos, total_victimas FROM sat WHERE anio < 2022"
    ).fetchall()}
    exigir(sat_anterior == {k: v for k, v in hd.items() if k[0] < 2022}, "Revisar el SAT 2017–2021")
    nombres = dict(db.execute("SELECT DISTINCT provincia_id, provincia_nombre FROM sat").fetchall())
    detectar = runpy.run_path(str(Path(__file__).with_name("sat-homicidios.py")))["detectar_femicidio"]
    revisiones = 0
    rows, puntos = [], []
    for i, grupo in enumerate(eventos.values(), 1):
        r = grupo[0]
        p = r["provincia_id"].zfill(2)
        if r["latitud_radio"] and r["longitud_radio"]:
            puntos.append([float(r["latitud_radio"]), float(r["longitud_radio"]), len(grupo)])
        for v in grupo:
            exigir(v["provincia_id"] == r["provincia_id"], "Hecho con dos provincias")
            marca, revisar = detectar(v, v["victima_sexo"])
            revisiones += int(revisar)
            rows.append((2025, p, nombres[p], None, None, 1, v["victima_sexo"], v["clase_arma"],
                         marca, v["victima_relacion_inculpado"], v["tipo_lugar"], i if len(grupo) > 1 else None))
    print(f"Menciones SAT pendientes de revisión humana: {revisiones}")
    db.executemany("INSERT INTO micro VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", rows)
    db.execute("""
        INSERT INTO sat
        SELECT provincia_id, provincia, anio, count(DISTINCT grupo)+count(*)-count(grupo),
               sum(cantidad_victimas), count(*) FILTER (WHERE femicidio = 'Si')
        FROM micro WHERE anio=2025 GROUP BY ALL
    """)
    control = db.execute("""
        SELECT anio, sum(total_hechos), sum(total_victimas) FROM sat
        WHERE anio >= 2022 GROUP BY anio
    """).fetchall()
    exigir({y: (h, v) for y, h, v in control} == {**SAT_PREVIO, 2025: HD[2025]}, "Cambió el SAT")
    # Las coordenadas se usan únicamente para agrupar, en memoria, por celda.
    js = """
        const { latLngToCell } = require('h3-js')
        const celdas = {}
        for (const [lat, lon, n] of JSON.parse(require('fs').readFileSync(0,'utf8'))) {
          const id = latLngToCell(lat, lon, 4)
          const celda = celdas[id] ??= [0, 0]
          celda[0]++
          celda[1] += n
        }
        process.stdout.write(JSON.stringify(celdas))
    """
    exigir(len(puntos) == 1319 and sum(x[2] for x in puntos) == 1369, "Cobertura H3 distinta")
    datos = subprocess.check_output(["node", "-e", js], input=json.dumps(puntos), text=True, cwd=ROOT)
    (salida / "h3-2025.json").write_text(json.dumps(json.loads(datos), sort_keys=True, indent=2) + "\n")


def generar(carpeta, salida):
    with duckdb.connect() as db:
        db.execute("SET threads=1")
        db.execute("BEGIN TRANSACTION")
        for nombre in ("snic_provincia_delito", "hechos_sat", "sat_provincia"):
            db.read_parquet(str(DATOS / (nombre + ".parquet"))).create_view(nombre)
        hd = snic(carpeta, db)
        sat(carpeta, db, hd, salida)
        db.execute("""
            CREATE TABLE anios AS SELECT DISTINCT 'snic' fuente, anio FROM totales
            UNION ALL SELECT DISTINCT 'sat', anio FROM sat
        """)
        for nombre, consulta in {
            "snic_provincia_delito": "detalle ORDER BY anio, provincia_id, tipo_delito_id",
            "snic_provincia": "totales ORDER BY anio, provincia_id",
            "sat_provincia": "sat ORDER BY anio, provincia_id",
            "hechos_sat": "micro ORDER BY anio, provincia_id, grupo, victima_sexo, medio_comision, vinculo, lugar_hecho, latitud, longitud, cantidad_victimas, femicidio",
            "anios_disponibles": "anios ORDER BY fuente, anio",
        }.items():
            db.sql("SELECT * FROM " + consulta).write_parquet(str(salida / (nombre + ".parquet")), compression="snappy")


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("carpeta", type=Path)
    cli.add_argument("--escribir", action="store_true", help="Reemplazar sólo los archivos locales validados")
    args = cli.parse_args()
    with TemporaryDirectory(dir=ROOT) as temp:
        generar(args.carpeta, Path(temp))
        for archivo in Path(temp).iterdir():
            if args.escribir:
                archivo.replace(DATOS / archivo.name)
            else:
                exigir(archivo.read_bytes() == (DATOS / archivo.name).read_bytes(), archivo.name)
