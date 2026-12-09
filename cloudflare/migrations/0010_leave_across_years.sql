ALTER TABLE leave_requests ADD COLUMN charged_days_end_year INTEGER CHECK (charged_days_end_year >= 0);
