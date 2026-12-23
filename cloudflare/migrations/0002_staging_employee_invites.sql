CREATE TABLE staging_employee_invites (
  code_hash TEXT PRIMARY KEY NOT NULL,
  employee_code TEXT UNIQUE NOT NULL CHECK (employee_code GLOB 'TEST-*'),
  payroll_group TEXT NOT NULL CHECK (payroll_group IN ('retail', 'office')),
  home_branch_id TEXT NOT NULL REFERENCES branches (branch_id),
  expires_at INTEGER NOT NULL,
  claimed_line_user_id TEXT UNIQUE
);

CREATE TRIGGER staging_employee_invite_claim
AFTER UPDATE OF claimed_line_user_id ON staging_employee_invites
WHEN OLD.claimed_line_user_id IS NULL AND NEW.claimed_line_user_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'staging database required')
    WHERE NOT EXISTS (SELECT 1 FROM database_environment WHERE id = 1 AND name = 'staging');
  INSERT INTO employees (employee_code, line_user_id, payroll_group, role, home_branch_id, active)
    VALUES (NEW.employee_code, NEW.claimed_line_user_id, NEW.payroll_group, 'STAFF', NEW.home_branch_id, 1);
END;
