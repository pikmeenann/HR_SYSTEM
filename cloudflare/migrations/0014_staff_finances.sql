CREATE TABLE IF NOT EXISTS staff_finances (
  entry_id TEXT PRIMARY KEY NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('legacy','staging')),
  employee_code TEXT NOT NULL,
  payroll_group TEXT NOT NULL CHECK (payroll_group IN ('office','retail')),
  branch_id TEXT NOT NULL,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('expense','advance')),
  category TEXT NOT NULL CHECK (category IN ('medical','uniform','other','advance')),
  note TEXT,
  work_date TEXT NOT NULL,
  amount_satang INTEGER NOT NULL CHECK (amount_satang > 0 AND amount_satang <= 1000000000),
  batch_id TEXT NOT NULL,
  recorded_by TEXT NOT NULL REFERENCES employees(employee_code),
  recorded_at TEXT NOT NULL,
  advance_date TEXT GENERATED ALWAYS AS (CASE WHEN entry_type = 'advance' THEN work_date END) STORED,
  UNIQUE (batch_id, source, employee_code),
  UNIQUE (source, employee_code, advance_date)
);
