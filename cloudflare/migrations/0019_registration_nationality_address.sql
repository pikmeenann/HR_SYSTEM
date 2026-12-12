ALTER TABLE employee_applications ADD COLUMN nationality TEXT CHECK (nationality IN ('thai','lao','myanmar'));
ALTER TABLE employee_applications ADD COLUMN contact_address TEXT;
