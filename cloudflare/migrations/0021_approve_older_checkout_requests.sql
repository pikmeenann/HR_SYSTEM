DROP TRIGGER IF EXISTS approve_checkout_request;

CREATE TRIGGER approve_checkout_request
AFTER UPDATE OF decision ON checkout_requests
WHEN OLD.decision = 'PENDING' AND NEW.decision = 'APPROVED'
BEGIN
  SELECT RAISE(ABORT, 'shift no longer open') WHERE NOT EXISTS (
    SELECT 1 FROM attendance_events i
    WHERE i.event_id = NEW.check_in_id AND i.employee_code = NEW.employee_code
      AND i.action = 'CHECK_IN' AND NEW.requested_checkout_at > i.recorded_at
      AND NOT EXISTS (
        SELECT 1 FROM attendance_events o
        WHERE o.employee_code = i.employee_code AND o.work_date = i.work_date AND o.action = 'CHECK_OUT'
      )
      AND NOT EXISTS (
        SELECT 1 FROM attendance_events n
        WHERE n.employee_code = i.employee_code AND n.action = 'CHECK_IN'
          AND n.recorded_at > i.recorded_at AND n.recorded_at <= NEW.requested_checkout_at
      )
  );
  INSERT INTO attendance_events (event_id, employee_code, idempotency_key, action, work_date, recorded_at, branch_id)
  SELECT 'REQUEST-' || event_id, employee_code, 'REQUEST-' || event_id, 'CHECK_OUT', work_date,
    NEW.requested_checkout_at, branch_id
  FROM attendance_events WHERE event_id = NEW.check_in_id;
END;
