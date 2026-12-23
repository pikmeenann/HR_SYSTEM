CREATE TABLE IF NOT EXISTS profile_changes (
  request_id TEXT PRIMARY KEY NOT NULL,
  employee_code TEXT NOT NULL REFERENCES employees(employee_code),
  profile_json TEXT NOT NULL CHECK (json_valid(profile_json)),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  submitted_at TEXT NOT NULL,
  reviewed_by TEXT REFERENCES employees(employee_code),
  reviewed_at TEXT
);
