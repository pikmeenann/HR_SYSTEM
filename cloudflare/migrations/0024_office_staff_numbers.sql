UPDATE branches SET name='ออฟฟิศ' WHERE branch_id='TEST-OFFICE';
UPDATE registration_options SET label='ออฟฟิศ' WHERE branch_id='TEST-OFFICE';

CREATE TABLE IF NOT EXISTS office_staff_numbers (
  number INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_code TEXT NOT NULL UNIQUE REFERENCES employees(employee_code)
);

INSERT OR IGNORE INTO office_staff_numbers(employee_code)
SELECT e.employee_code
FROM employees e JOIN employee_applications a ON a.line_user_id=e.line_user_id
WHERE e.home_branch_id='TEST-OFFICE' AND a.status='APPROVED' AND e.role IN ('STAFF','MANAGER')
  AND NOT EXISTS (SELECT 1 FROM office_staff_numbers n WHERE n.employee_code=e.employee_code)
ORDER BY a.reviewed_at, a.submitted_at, a.application_id;

CREATE TRIGGER IF NOT EXISTS office_staff_number_on_approval
AFTER INSERT ON employees
WHEN NEW.home_branch_id='TEST-OFFICE' AND NEW.employee_code GLOB 'TEST-APP-*'
  AND NEW.role IN ('STAFF','MANAGER')
BEGIN
  INSERT INTO office_staff_numbers(employee_code) VALUES(NEW.employee_code);
END;

CREATE TRIGGER IF NOT EXISTS office_staff_number_on_transfer
AFTER UPDATE OF home_branch_id ON employees
WHEN OLD.home_branch_id<>'TEST-OFFICE' AND NEW.home_branch_id='TEST-OFFICE'
  AND NEW.employee_code GLOB 'TEST-APP-*' AND NEW.role IN ('STAFF','MANAGER')
  AND NOT EXISTS (SELECT 1 FROM office_staff_numbers n WHERE n.employee_code=NEW.employee_code)
BEGIN
  INSERT INTO office_staff_numbers(employee_code) VALUES(NEW.employee_code);
END;
