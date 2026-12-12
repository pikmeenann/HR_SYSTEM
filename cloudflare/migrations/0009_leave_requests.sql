CREATE TABLE leave_entitlements (
  employee_code TEXT NOT NULL REFERENCES employees(employee_code),
  leave_type TEXT NOT NULL CHECK (leave_type IN ('SICK', 'VACATION', 'OTHER')),
  leave_year INTEGER NOT NULL,
  granted_days INTEGER NOT NULL CHECK (granted_days >= 0),
  PRIMARY KEY (employee_code, leave_type, leave_year)
);

CREATE TABLE leave_requests (
  request_id TEXT PRIMARY KEY NOT NULL,
  employee_code TEXT NOT NULL REFERENCES employees(employee_code),
  leave_type TEXT NOT NULL CHECK (leave_type IN ('SICK', 'VACATION', 'OTHER')),
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL CHECK (end_date >= start_date),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
  charged_days INTEGER CHECK (charged_days >= 0),
  submitted_at TEXT NOT NULL,
  reviewed_by TEXT REFERENCES employees(employee_code),
  reviewed_at TEXT
);

CREATE INDEX leave_employee_dates ON leave_requests (employee_code, start_date, end_date);
