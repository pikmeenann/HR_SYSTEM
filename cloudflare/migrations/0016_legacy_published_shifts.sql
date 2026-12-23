CREATE TABLE IF NOT EXISTS legacy_published_shifts (
  shift_id TEXT PRIMARY KEY NOT NULL,
  employee_code TEXT NOT NULL REFERENCES legacy_roster_preview(employee_code),
  branch_id TEXT NOT NULL REFERENCES branches(branch_id),
  work_date TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('shift', 'off')),
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  break_minutes INTEGER NOT NULL CHECK (break_minutes >= 0),
  published_by TEXT NOT NULL REFERENCES employees(employee_code),
  CHECK (ends_at > starts_at AND ends_at - starts_at <= 86400),
  CHECK (break_minutes * 60 < ends_at - starts_at),
  UNIQUE (employee_code, starts_at)
);

CREATE INDEX IF NOT EXISTS legacy_published_shifts_employee_date ON legacy_published_shifts (employee_code, work_date);

CREATE TRIGGER IF NOT EXISTS legacy_published_shifts_no_overlap
BEFORE INSERT ON legacy_published_shifts
WHEN EXISTS (
  SELECT 1 FROM legacy_published_shifts
  WHERE employee_code = NEW.employee_code AND starts_at < NEW.ends_at AND ends_at > NEW.starts_at
)
BEGIN
  SELECT RAISE(ABORT, 'shift_overlap');
END;
