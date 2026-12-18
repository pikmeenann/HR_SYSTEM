-- Apply after loading the legacy archive. Fresh databases without an archive do not need these indexes.
-- Build these separately after measuring D1 write headroom. An index build touches the existing archive,
-- and the retail sync Worker requires the first index before it can be updated.
CREATE INDEX IF NOT EXISTS hr_legacy_attendance_att_id
  ON legacy_archive_Attendance_Log (att_id);
-- The staging archive already has _legacy_index_Attendance_Log_date.
CREATE INDEX IF NOT EXISTS hr_legacy_attendance_employee_date
  ON legacy_archive_Attendance_Log (employee_code, date);
