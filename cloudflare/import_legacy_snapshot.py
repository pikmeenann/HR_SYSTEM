"""Build a private SQLite snapshot of the legacy HR workbook for migration checks."""

import argparse
from datetime import date, datetime, time, timedelta
from hashlib import file_digest
from pathlib import Path
import re
import sqlite3

from openpyxl import load_workbook


def identifier(name):
    return '"' + name.replace('"', '""') + '"'


def column_names(header):
    used = set()
    names = []
    for index, value in enumerate(header, 1):
        base = re.sub(r"[^\w]+", "_", str(value or "").strip()).strip("_") or f"column_{index}"
        name = base
        suffix = 2
        while name.casefold() in used or name.casefold() == "_source_row":
            name = f"{base}_{suffix}"
            suffix += 1
        used.add(name.casefold())
        names.append(name)
    return names


def sqlite_value(value):
    if isinstance(value, (date, datetime, time)):
        return value.isoformat()
    if isinstance(value, timedelta):
        return str(value)
    return value


def import_sheet(connection, sheet):
    rows = sheet.iter_rows(values_only=True)
    header = next(rows, ())
    if not header:
        return 0
    columns = column_names(header)
    table = identifier(sheet.title)
    column_sql = ", ".join(map(identifier, columns))
    connection.execute(f"CREATE TABLE {table} (_source_row INTEGER PRIMARY KEY, {column_sql})")
    placeholders = ", ".join("?" for _ in range(len(columns) + 1))

    def source_rows():
        for row_number, row in enumerate(rows, 2):
            if not any(value is not None for value in row):
                continue
            if any(value is not None for value in row[len(columns):]):
                raise ValueError(f"{sheet.title} row {row_number} exceeds the header width")
            values = tuple(map(sqlite_value, row[:len(columns)]))
            yield (row_number, *values, *((None,) * (len(columns) - len(values))))

    inserted = connection.executemany(f"INSERT INTO {table} VALUES ({placeholders})", source_rows())
    expected_count = inserted.rowcount
    actual_count = connection.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
    if actual_count != expected_count:
        raise ValueError(f"Row count mismatch in {sheet.title}")
    for column in ("employee_code", "branch_id", "date", "payroll_period"):
        if column in columns:
            index = identifier(f"_legacy_index_{sheet.title}_{column}")
            connection.execute(f"CREATE INDEX {index} ON {table} ({identifier(column)})")
    return actual_count


def reconcile(connection, sheets):
    master = connection.execute(
        """SELECT COUNT(*), COUNT(DISTINCT NULLIF(trim(CAST(employee_code AS TEXT)), ''))
           FROM Employee_Master"""
    ).fetchone()
    print(f"Employee_Master distinct populated employee codes: {master[1]}/{master[0]}")
    for sheet in sheets:
        columns = {item[1] for item in connection.execute(f"PRAGMA table_info({identifier(sheet)})")}
        if sheet == "Employee_Master" or "employee_code" not in columns:
            continue
        unmatched = connection.execute(
            f"""SELECT count(*) FROM {identifier(sheet)} AS source
                WHERE NOT EXISTS (SELECT 1 FROM Employee_Master AS employee
                  WHERE NULLIF(trim(CAST(source.employee_code AS TEXT)), '') =
                        NULLIF(trim(CAST(employee.employee_code AS TEXT)), ''))"""
        ).fetchone()[0]
        if unmatched:
            print(f"{sheet} rows without a matching employee code: {unmatched}")


def import_workbook(source, destination):
    with source.open("rb") as workbook_bytes:
        checksum = file_digest(workbook_bytes, "sha256").hexdigest()
    workbook = load_workbook(source, read_only=True, data_only=True, keep_links=False)
    try:
        # Reserve the destination without overwriting any prior snapshot.
        destination.touch(exist_ok=False)
        connection = None
        try:
            connection = sqlite3.connect(destination)
            with connection:
                connection.execute("BEGIN")
                connection.execute(
                    "CREATE TABLE import_manifest (sheet TEXT PRIMARY KEY, row_count INTEGER, workbook_sha256 TEXT)"
                )
                for sheet in workbook:
                    count = import_sheet(connection, sheet)
                    connection.execute("INSERT INTO import_manifest VALUES (?, ?, ?)", (sheet.title, count, checksum))
                    print(f"{sheet.title}: {count}")
                reconcile(connection, workbook.sheetnames)
                if connection.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                    raise ValueError("SQLite integrity check failed")
        except BaseException:
            if connection is not None:
                connection.close()
                connection = None
            destination.unlink()
            raise
        finally:
            if connection is not None:
                connection.close()
    finally:
        workbook.close()


def export_d1_archive(snapshot, destination):
    disk = sqlite3.connect(snapshot.resolve().as_uri() + "?mode=ro", uri=True)
    archive = sqlite3.connect(":memory:")
    try:
        disk.backup(archive)
        tables = archive.execute("SELECT name FROM sqlite_schema WHERE type = 'table'").fetchall()
        for (table,) in tables:
            archive.execute(f"ALTER TABLE {identifier(table)} RENAME TO {identifier('legacy_archive_' + table)}")
        with destination.open("x", encoding="utf-8", newline="\n") as output:
            for statement in archive.iterdump():
                if statement not in ("BEGIN TRANSACTION;", "COMMIT;"):
                    output.write(statement + "\n")
    finally:
        archive.close()
        disk.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--d1-sql", type=Path, help="Also write a private archive SQL file for D1 import")
    args = parser.parse_args()
    import_workbook(args.source, args.destination)
    if args.d1_sql:
        export_d1_archive(args.destination, args.d1_sql)
