ALTER TABLE employees ADD COLUMN leave_owner_only INTEGER NOT NULL DEFAULT 0 CHECK (leave_owner_only IN (0,1));
