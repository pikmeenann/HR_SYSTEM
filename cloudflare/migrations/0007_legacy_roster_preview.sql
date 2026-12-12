CREATE TABLE legacy_roster_preview (
  employee_code TEXT PRIMARY KEY,
  branch_code TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  branch_order INTEGER NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  nickname TEXT NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0, 1))
);

CREATE TABLE legacy_roster_reviewer (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  employee_code TEXT NOT NULL REFERENCES employees(employee_code),
  line_user_id TEXT NOT NULL
);
