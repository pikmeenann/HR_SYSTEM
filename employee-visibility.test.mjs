import assert from 'node:assert/strict';
import test from 'node:test';
import { canViewEmployee } from './employee-visibility.mjs';

const managers = new Set(['manager-a', 'manager-b']);
const employees = [
  { employeeCode: 'retail-p', group: 'retail', branch: 'PikMee' },
  { employeeCode: 'retail-c', group: 'retail', branch: 'CadoCado' },
  { employeeCode: 'office-a', group: 'office' },
];
const viewer = (employeeCode, role) => ({ employeeCode, role });

test('owners see all employees across both brands and the office', () => {
  for (const code of ['owner-a', 'owner-b']) {
    assert.ok(employees.every(employee => canViewEmployee(viewer(code, 'OWNER'), employee, managers)));
  }
});

test('assigned managers see both brands and cannot view other office employees', () => {
  for (const code of managers) {
    assert.deepEqual(employees.map(employee => canViewEmployee(viewer(code, 'MANAGER'), employee, managers)), [true, true, false]);
    assert.equal(canViewEmployee(viewer(code, 'MANAGER'), { employeeCode: 'unknown' }, managers), false);
  }
});

test('other roles only see themselves and unauthenticated viewers see nothing', () => {
  for (const role of ['STAFF', 'HR', 'MANAGER']) {
    assert.equal(canViewEmployee(viewer('other', role), employees[0], managers), false);
    assert.equal(canViewEmployee(viewer('office-a', role), employees[2], managers), true);
  }
  assert.equal(canViewEmployee(null, employees[0], managers), false);
});
