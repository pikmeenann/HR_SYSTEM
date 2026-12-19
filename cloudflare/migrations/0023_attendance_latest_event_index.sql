CREATE INDEX IF NOT EXISTS attendance_events_employee_recorded_at
  ON attendance_events (employee_code, recorded_at);
