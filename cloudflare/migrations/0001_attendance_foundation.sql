PRAGMA foreign_keys = ON;

CREATE TABLE database_environment (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  name TEXT NOT NULL CHECK (name IN ('staging', 'production'))
);

CREATE TABLE branches (
  branch_id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  latitude REAL,
  longitude REAL,
  radius_m INTEGER,
  CHECK (
    (latitude IS NULL AND longitude IS NULL AND radius_m IS NULL)
    OR (latitude IS NOT NULL AND longitude IS NOT NULL AND radius_m IS NOT NULL
      AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180 AND radius_m > 0)
  )
);

CREATE TABLE employees (
  employee_code TEXT PRIMARY KEY NOT NULL,
  line_user_id TEXT NOT NULL UNIQUE,
  payroll_group TEXT NOT NULL CHECK (payroll_group IN ('retail', 'office')),
  role TEXT NOT NULL CHECK (role IN ('STAFF', 'MANAGER', 'HR', 'OWNER')),
  home_branch_id TEXT NOT NULL REFERENCES branches (branch_id),
  active INTEGER NOT NULL CHECK (active IN (0, 1))
);

CREATE TABLE attendance_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  employee_code TEXT NOT NULL REFERENCES employees (employee_code),
  idempotency_key TEXT NOT NULL,
  action TEXT NOT NULL,
  work_date TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  branch_id TEXT NOT NULL REFERENCES branches (branch_id),
  private_photo_key TEXT,
  UNIQUE (employee_code, idempotency_key)
);

CREATE INDEX attendance_events_employee_date
  ON attendance_events (employee_code, work_date, recorded_at);
