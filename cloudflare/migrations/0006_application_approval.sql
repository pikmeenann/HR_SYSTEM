ALTER TABLE employee_applications ADD COLUMN reviewed_by TEXT REFERENCES employees(employee_code);
ALTER TABLE employee_applications ADD COLUMN reviewed_at TEXT;

CREATE TRIGGER approve_test_employee_application
AFTER UPDATE OF status ON employee_applications
WHEN OLD.status = 'PENDING' AND NEW.status = 'APPROVED'
BEGIN
  SELECT RAISE(ABORT, 'staging database required') WHERE NOT EXISTS (
    SELECT 1 FROM database_environment WHERE id = 1 AND name = 'staging'
  );
  INSERT INTO employees (employee_code, line_user_id, payroll_group, role, home_branch_id, active)
  SELECT 'TEST-APP-' || NEW.application_id, NEW.line_user_id,
    CASE WHEN branch_id = 'TEST-OFFICE' THEN 'office' ELSE 'retail' END, 'STAFF', branch_id, 1
  FROM registration_options WHERE option_id = NEW.option_id AND active = 1 AND branch_id GLOB 'TEST-*';
  SELECT RAISE(ABORT, 'test branch required') WHERE changes() <> 1;
END;
