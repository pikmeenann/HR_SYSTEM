-- A day off applies to shifts starting on that work date. Real shifts still
-- conflict when their time intervals overlap, even across different work dates.
CREATE TRIGGER IF NOT EXISTS published_shifts_work_date_no_overlap
BEFORE INSERT ON published_shifts
WHEN EXISTS (
  SELECT 1 FROM published_shifts AS existing
  WHERE existing.employee_code = NEW.employee_code
    AND (
      (existing.work_date = NEW.work_date AND (existing.kind = 'off' OR NEW.kind = 'off'))
      OR (existing.kind = 'shift' AND NEW.kind = 'shift'
        AND existing.starts_at < NEW.ends_at AND existing.ends_at > NEW.starts_at)
    )
)
BEGIN
  SELECT RAISE(ABORT, 'shift_overlap');
END;

CREATE TRIGGER IF NOT EXISTS legacy_published_shifts_work_date_no_overlap
BEFORE INSERT ON legacy_published_shifts
WHEN EXISTS (
  SELECT 1 FROM legacy_published_shifts AS existing
  WHERE existing.employee_code = NEW.employee_code
    AND (
      (existing.work_date = NEW.work_date AND (existing.kind = 'off' OR NEW.kind = 'off'))
      OR (existing.kind = 'shift' AND NEW.kind = 'shift'
        AND existing.starts_at < NEW.ends_at AND existing.ends_at > NEW.starts_at)
    )
)
BEGIN
  SELECT RAISE(ABORT, 'shift_overlap');
END;

DROP TRIGGER IF EXISTS published_shifts_no_overlap;
DROP TRIGGER IF EXISTS legacy_published_shifts_no_overlap;
