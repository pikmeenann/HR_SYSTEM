ALTER TABLE staff_finances ADD COLUMN installment_satang INTEGER
  CHECK (installment_satang IS NULL OR installment_satang BETWEEN 1 AND amount_satang);
ALTER TABLE staff_finances ADD COLUMN first_deduction_month TEXT
  CHECK (first_deduction_month IS NULL OR (entry_type = 'advance' AND installment_satang IS NOT NULL));
CREATE INDEX staff_finances_advance_deduction_month
  ON staff_finances(first_deduction_month) WHERE entry_type = 'advance' AND payroll_group = 'retail';
