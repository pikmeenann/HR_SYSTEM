CREATE TABLE IF NOT EXISTS retail_attendance_sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_row INTEGER NOT NULL CHECK (next_row >= 2),
  last_success_at TEXT
);

INSERT OR IGNORE INTO retail_attendance_sync_state (id, next_row) VALUES (1, 2);
