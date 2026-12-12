import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultOfficeShift } from './office-schedule.mjs';

test('proposes an office shift on a normal Monday and Saturday', () => {
  for (const workDate of ['2026-12-07', '2026-12-12']) {
    const shift = defaultOfficeShift(workDate);
    assert.deepEqual(shift, {
      workDate, startTime: '07:30', endTime: '16:30', breakMinutes: 60,
    });
    const toMinutes = (time) => {
      const [hours, minutes] = time.split(':').map(Number);
      return hours * 60 + minutes;
    };
    assert.equal(toMinutes(shift.endTime) - toMinutes(shift.startTime) - shift.breakMinutes, 480);
  }
});

test('leaves Sunday and office holidays open for explicit scheduling', () => {
  assert.equal(defaultOfficeShift('2026-12-06'), null);
  assert.equal(defaultOfficeShift('2026-12-05'), null);
  assert.equal(defaultOfficeShift('2026-02-16'), null);
  assert.equal(defaultOfficeShift('2026-02-14').startTime, '07:30');
});

test('reports a missing calendar instead of drafting shifts for an unknown year', () => {
  assert.throws(() => defaultOfficeShift('2028-01-03'), /missing/);
});
