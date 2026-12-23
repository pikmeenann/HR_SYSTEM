import assert from 'node:assert/strict';
import test from 'node:test';
import { isCompanyHoliday, workedDayMultiplier } from './company-holidays.mjs';

test('the company calendars keep each group’s Chinese New Year dates', () => {
  assert.equal(isCompanyHoliday('retail', '2026-02-14'), true);
  assert.equal(isCompanyHoliday('office', '2026-02-14'), false);
  assert.equal(isCompanyHoliday('retail', '2026-02-17'), false);
  assert.equal(isCompanyHoliday('office', '2026-02-17'), true);
});

test('verified work on a company holiday or office Sunday has a 2x multiplier', () => {
  assert.equal(workedDayMultiplier('office', '2026-12-06'), 2);
  assert.equal(workedDayMultiplier('retail', '2026-12-06'), 1);
  assert.equal(workedDayMultiplier('retail', '2026-02-15'), 2);
  assert.equal(workedDayMultiplier('office', '2027-05-03'), 2);
  assert.equal(workedDayMultiplier('office', '2027-05-01'), 1);
});

test('an absent calendar or invalid date cannot affect payroll silently', () => {
  assert.equal(workedDayMultiplier('retail', '2027-01-01'), 2);
  assert.equal(workedDayMultiplier('retail', '2027-02-06'), 1);
  assert.throws(() => workedDayMultiplier('retail', '2028-01-01'), /missing/);
  assert.throws(() => workedDayMultiplier('office', '2027-02-29'), /Invalid/);
});
