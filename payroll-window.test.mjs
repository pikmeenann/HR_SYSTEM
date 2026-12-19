import assert from 'node:assert/strict';
import test from 'node:test';
import { bangkokWorkDate, payrollWindow } from './payroll-window.mjs';

test('retail and office have independent inclusive cutoff dates', () => {
  for (const [group, cutoff] of [['retail', 20], ['office', 25]]) {
    const window = (day) => payrollWindow(group, '2026-12-' + day);
    assert.deepEqual(window(cutoff), {
      group, startDate: '2026-11-' + (cutoff + 1), endDate: '2026-12-' + cutoff,
    });
    assert.deepEqual(window(cutoff + 1), {
      group, startDate: '2026-12-' + (cutoff + 1), endDate: '2027-01-' + cutoff,
    });
  }
  assert.equal(payrollWindow('retail', '2026-12-23').endDate, '2027-01-20');
  assert.equal(payrollWindow('office', '2026-12-23').endDate, '2026-12-25');
});

test('overnight checkout can use the assigned shift date at the Thai cutoff', () => {
  const shiftDate = bangkokWorkDate(new Date('2026-12-20T16:59:59Z'));
  const checkoutDate = bangkokWorkDate(new Date('2026-12-20T17:00:00Z'));
  assert.equal(shiftDate, '2026-12-20');
  assert.equal(checkoutDate, '2026-12-21');
  assert.equal(payrollWindow('retail', shiftDate).endDate, '2026-12-20');
  assert.equal(payrollWindow('retail', checkoutDate).endDate, '2027-01-20');
});

test('accepts a leap day and rejects invalid dates and unassigned groups', () => {
  assert.equal(payrollWindow('office', '2028-02-29').endDate, '2028-03-25');
  assert.throws(() => payrollWindow('office', '2026-02-29'), RangeError);
  assert.throws(() => payrollWindow('other', '2026-02-25'), RangeError);
});

test('the two payroll workbooks use distinct windows for each shared closing month', () => {
  const referenceWindows = [
    ['office', '2026-09-26', '2026-10-25'],
    ['office', '2026-10-26', '2026-11-25'],
    ['retail', '2026-09-21', '2026-10-20'],
    ['retail', '2026-10-21', '2026-11-20'],
  ];
  for (const [group, startDate, endDate] of referenceWindows) {
    const expected = { group, startDate, endDate };
    assert.deepEqual(payrollWindow(group, startDate), expected);
    assert.deepEqual(payrollWindow(group, endDate), expected);
  }
});
