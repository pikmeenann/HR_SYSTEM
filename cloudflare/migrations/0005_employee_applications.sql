CREATE TABLE registration_options (
  option_id TEXT PRIMARY KEY NOT NULL,
  branch_id TEXT NOT NULL REFERENCES branches(branch_id),
  employer_code TEXT NOT NULL,
  label TEXT NOT NULL,
  display_order INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1))
);

CREATE TABLE employee_applications (
  application_id TEXT PRIMARY KEY NOT NULL,
  line_user_id TEXT UNIQUE NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  nickname TEXT NOT NULL,
  birth_date TEXT,
  birthday_greeting INTEGER NOT NULL CHECK (birthday_greeting IN (0,1)),
  gender TEXT CHECK (gender IN ('man','woman','another')),
  option_id TEXT NOT NULL REFERENCES registration_options(option_id),
  document_type TEXT NOT NULL CHECK (document_type IN ('id_card','passport')),
  document_mime TEXT NOT NULL,
  document_bytes BLOB NOT NULL,
  submitted_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED'))
);

INSERT INTO registration_options (option_id, branch_id, employer_code, label, display_order)
SELECT 'test-office-sf', branch_id, 'SF', 'ออฟฟิศ SF (ทดสอบ)', 10 FROM branches WHERE branch_id = 'TEST-OFFICE'
UNION ALL
SELECT 'test-office-pikmee', branch_id, 'PIKMEE', 'สำนักงาน PikMee (ทดสอบ)', 20 FROM branches WHERE branch_id = 'TEST-OFFICE';

WITH legacy(branch_id, label, employer, position) AS (VALUES
  ('TEST-P CL', 'พิคมี ชิดลม', 'PIKMEE', 30),
  ('TEST-P LP', 'พิคมี ลาดพร้าว', 'PIKMEE', 40),
  ('TEST-P PK', 'พิคมี ปิ่นเกล้า', 'PIKMEE', 50),
  ('TEST-P BN', 'พิคมี บางนา', 'PIKMEE', 60),
  ('TEST-P R9', 'พิคมี พระราม 9', 'PIKMEE', 70),
  ('TEST-P R3', 'พิคมี พระราม 3', 'PIKMEE', 80),
  ('TEST-P EV', 'พิคมี อีสต์วิลล์', 'PIKMEE', 90),
  ('TEST-P FI', 'พิคมี แฟชั่น', 'PIKMEE', 100),
  ('TEST-P SC', 'พิคมี สีลม', 'PIKMEE', 110),
  ('TEST-P R2', 'พิคมี พระราม 2', 'PIKMEE', 120),
  ('TEST-C LP', 'คาโด้ ลาดพร้าว', 'CADO', 130),
  ('TEST-C PK', 'คาโด้ ปิ่นเกล้า', 'CADO', 140),
  ('TEST-C EV', 'คาโด้ อีสต์วิลล์', 'CADO', 150),
  ('TEST-C R9', 'คาโด้ พระราม 9', 'CADO', 160),
  ('TEST-C R2', 'คาโด้ พระราม 2', 'CADO', 170),
  ('TEST-C BN', 'คาโด้ บางนา', 'CADO', 180),
  ('TEST-C CL', 'คาโด้ ชิดลม', 'CADO', 190),
  ('TEST-C R3', 'คาโด้ พระราม 3', 'CADO', 200)
)
INSERT INTO branches (branch_id, name) SELECT branch_id, label FROM legacy WHERE EXISTS (SELECT 1 FROM database_environment WHERE id = 1 AND name = 'staging');

WITH legacy(branch_id, label, employer, position) AS (VALUES
  ('TEST-P CL', 'พิคมี ชิดลม', 'PIKMEE', 30),
  ('TEST-P LP', 'พิคมี ลาดพร้าว', 'PIKMEE', 40),
  ('TEST-P PK', 'พิคมี ปิ่นเกล้า', 'PIKMEE', 50),
  ('TEST-P BN', 'พิคมี บางนา', 'PIKMEE', 60),
  ('TEST-P R9', 'พิคมี พระราม 9', 'PIKMEE', 70),
  ('TEST-P R3', 'พิคมี พระราม 3', 'PIKMEE', 80),
  ('TEST-P EV', 'พิคมี อีสต์วิลล์', 'PIKMEE', 90),
  ('TEST-P FI', 'พิคมี แฟชั่น', 'PIKMEE', 100),
  ('TEST-P SC', 'พิคมี สีลม', 'PIKMEE', 110),
  ('TEST-P R2', 'พิคมี พระราม 2', 'PIKMEE', 120),
  ('TEST-C LP', 'คาโด้ ลาดพร้าว', 'CADO', 130),
  ('TEST-C PK', 'คาโด้ ปิ่นเกล้า', 'CADO', 140),
  ('TEST-C EV', 'คาโด้ อีสต์วิลล์', 'CADO', 150),
  ('TEST-C R9', 'คาโด้ พระราม 9', 'CADO', 160),
  ('TEST-C R2', 'คาโด้ พระราม 2', 'CADO', 170),
  ('TEST-C BN', 'คาโด้ บางนา', 'CADO', 180),
  ('TEST-C CL', 'คาโด้ ชิดลม', 'CADO', 190),
  ('TEST-C R3', 'คาโด้ พระราม 3', 'CADO', 200)
)
INSERT INTO registration_options (option_id, branch_id, employer_code, label, display_order)
SELECT branch_id, branch_id, employer, label, position FROM legacy WHERE EXISTS (SELECT 1 FROM database_environment WHERE id = 1 AND name = 'staging');
