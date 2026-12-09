CREATE TABLE IF NOT EXISTS staff_changes (
  change_id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('staging', 'legacy')),
  employee_code TEXT NOT NULL,
  account_code TEXT REFERENCES employees(employee_code),
  kind TEXT NOT NULL CHECK (kind IN ('temporary', 'permanent', 'resignation')),
  branch_id TEXT REFERENCES branches(branch_id),
  start_date TEXT NOT NULL,
  end_date TEXT,
  reason TEXT,
  note TEXT,
  changed_by TEXT NOT NULL REFERENCES employees(employee_code),
  changed_at TEXT NOT NULL,
  CHECK (
    (kind = 'resignation' AND branch_id IS NULL AND end_date IS NULL AND reason IS NOT NULL)
    OR (kind = 'permanent' AND branch_id IS NOT NULL AND end_date IS NULL AND reason IS NULL)
    OR (kind = 'temporary' AND branch_id IS NOT NULL AND end_date >= start_date AND reason IS NULL)
  )
);
