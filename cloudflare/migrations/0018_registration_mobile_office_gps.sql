ALTER TABLE employee_applications ADD COLUMN mobile TEXT;

UPDATE branches SET latitude = 14.084000, longitude = 100.629515, radius_m = 50
WHERE branch_id IN ('OFFICE','HQ','TEST-OFFICE');
