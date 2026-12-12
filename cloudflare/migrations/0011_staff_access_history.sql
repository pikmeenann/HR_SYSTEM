CREATE TABLE staff_access_history (
  change_id TEXT PRIMARY KEY NOT NULL,
  employee_code TEXT NOT NULL REFERENCES employees(employee_code),
  changed_by TEXT NOT NULL REFERENCES employees(employee_code),
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  changed_at TEXT NOT NULL
);

CREATE INDEX staff_access_employee_date ON staff_access_history (employee_code, changed_at);
