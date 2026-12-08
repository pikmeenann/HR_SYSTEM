CREATE TABLE checkout_requests (
  check_in_id TEXT PRIMARY KEY NOT NULL REFERENCES attendance_events(event_id),
  employee_code TEXT NOT NULL REFERENCES employees(employee_code),
  requested_checkout_at TEXT NOT NULL,
  reason TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  decision TEXT NOT NULL DEFAULT 'PENDING' CHECK (decision IN ('PENDING', 'APPROVED', 'REJECTED')),
  reviewed_by TEXT REFERENCES employees(employee_code),
  reviewed_at TEXT
);

CREATE TRIGGER approve_checkout_request
AFTER UPDATE OF decision ON checkout_requests
WHEN OLD.decision = 'PENDING' AND NEW.decision = 'APPROVED'
BEGIN
  SELECT RAISE(ABORT, 'shift no longer open') WHERE NOT EXISTS (
    SELECT 1 FROM attendance_events WHERE event_id = NEW.check_in_id AND employee_code = NEW.employee_code
      AND action = 'CHECK_IN'
      AND event_id = (SELECT event_id FROM attendance_events WHERE employee_code = NEW.employee_code
        ORDER BY recorded_at DESC, rowid DESC LIMIT 1)
  );
  INSERT INTO attendance_events (event_id, employee_code, idempotency_key, action, work_date, recorded_at, branch_id)
  SELECT 'REQUEST-' || event_id, employee_code, 'REQUEST-' || event_id, 'CHECK_OUT', work_date,
    NEW.requested_checkout_at, branch_id
  FROM attendance_events WHERE event_id = NEW.check_in_id;
END;
