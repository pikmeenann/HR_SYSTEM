CREATE TABLE IF NOT EXISTS office_breaks (
  check_in_id TEXT PRIMARY KEY REFERENCES attendance_events(event_id),
  employee_code TEXT NOT NULL REFERENCES employees(employee_code),
  started_at TEXT NOT NULL,
  ended_at TEXT,
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS office_breaks_one_open
ON office_breaks(employee_code) WHERE ended_at IS NULL;
