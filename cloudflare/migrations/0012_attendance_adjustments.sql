CREATE TABLE IF NOT EXISTS attendance_adjustments (
  adjustment_id TEXT PRIMARY KEY NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('staging', 'legacy')),
  employee_code TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  payroll_group TEXT NOT NULL CHECK (payroll_group IN ('retail', 'office')),
  work_date TEXT NOT NULL,
  check_in_at TEXT,
  check_out_at TEXT,
  reason TEXT NOT NULL,
  requested_by TEXT NOT NULL REFERENCES employees(employee_code),
  requested_at TEXT NOT NULL,
  decision TEXT NOT NULL DEFAULT 'PENDING' CHECK (decision IN ('PENDING', 'APPROVED', 'REJECTED')),
  reviewed_by TEXT REFERENCES employees(employee_code),
  reviewed_at TEXT,
  CHECK (check_in_at IS NOT NULL OR check_out_at IS NOT NULL),
  CHECK (check_in_at IS NULL OR check_out_at IS NULL OR check_in_at < check_out_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS attendance_adjustments_one_pending_day
  ON attendance_adjustments (source, employee_code, work_date) WHERE decision = 'PENDING';

CREATE INDEX IF NOT EXISTS attendance_adjustments_reporting
  ON attendance_adjustments (source, work_date, employee_code, decision);

CREATE VIEW IF NOT EXISTS attendance_adjustment_events AS
WITH candidates AS (
  SELECT rowid AS sequence, source, adjustment_id, employee_code, branch_id, work_date, reviewed_at,
    'CHECK_IN' AS action, check_in_at AS recorded_at
  FROM attendance_adjustments WHERE decision = 'APPROVED' AND check_in_at IS NOT NULL
  UNION ALL
  SELECT rowid, source, adjustment_id, employee_code, branch_id, work_date, reviewed_at, 'CHECK_OUT', check_out_at
  FROM attendance_adjustments WHERE decision = 'APPROVED' AND check_out_at IS NOT NULL
),
ranked AS (
  SELECT *, row_number() OVER (
    PARTITION BY source, employee_code, work_date, action ORDER BY reviewed_at DESC, sequence DESC
  ) AS rank
  FROM candidates
)
SELECT source, adjustment_id, employee_code, branch_id, work_date, action, recorded_at, sequence
FROM ranked WHERE rank = 1;

CREATE VIEW IF NOT EXISTS effective_attendance_events AS
SELECT a.event_id, a.employee_code, a.branch_id, a.work_date, a.action, a.recorded_at, a.rowid AS row_order
FROM attendance_events a
WHERE NOT EXISTS (
  SELECT 1 FROM attendance_adjustment_events r WHERE r.source = 'staging'
    AND r.employee_code = a.employee_code AND r.work_date = a.work_date AND r.action = a.action
)
UNION ALL
SELECT 'ADJUSTMENT-' || adjustment_id || '-' || action, employee_code, branch_id, work_date, action, recorded_at, sequence
FROM attendance_adjustment_events WHERE source = 'staging';

CREATE VIEW IF NOT EXISTS effective_legacy_attendance AS
SELECT a._source_row, a.employee_code, a.branch_id, a.date, a.datetime, a.check_type, a.photo_url, 0 AS approved_correction
FROM legacy_archive_Attendance_Log a
WHERE NOT EXISTS (
  SELECT 1 FROM attendance_adjustment_events r WHERE r.source = 'legacy'
    AND r.employee_code = a.employee_code AND r.work_date = substr(a.date,1,10) AND r.action = a.check_type
)
UNION ALL
SELECT sequence, employee_code, branch_id, work_date, strftime('%Y-%m-%dT%H:%M:%S', recorded_at, '+7 hours'),
  action, NULL, 1
FROM attendance_adjustment_events WHERE source = 'legacy';
