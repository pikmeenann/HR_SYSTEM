ALTER TABLE attendance_events ADD COLUMN latitude REAL;
ALTER TABLE attendance_events ADD COLUMN longitude REAL;
ALTER TABLE attendance_events ADD COLUMN accuracy_m REAL;
ALTER TABLE attendance_events ADD COLUMN selfie_jpeg_base64 TEXT;

UPDATE branches
SET latitude = 14.084009, longitude = 100.6294454, radius_m = 300
WHERE branch_id = 'TEST-OFFICE'
  AND EXISTS (SELECT 1 FROM database_environment WHERE id = 1 AND name = 'staging');
