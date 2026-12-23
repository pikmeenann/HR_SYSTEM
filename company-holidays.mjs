const companyHolidays = new Map([
  ['retail:2026', [
    '01-01', '02-14', '02-15', '04-13', '04-14', '04-15', '05-01',
    '06-03', '07-28', '08-12', '08-26', '12-05', '12-31',
  ]],
  ['office:2026', [
    '01-01', '02-16', '02-17', '04-13', '04-14', '04-15', '05-01',
    '06-03', '07-28', '08-12', '08-26', '12-05', '12-31',
  ]],
  ['retail:2027', [
    '01-01', '02-03', '02-04', '04-13', '04-14', '04-15', '05-01',
    '06-03', '07-28', '08-12', '08-15', '12-05', '12-31',
  ]],
  ['office:2027', [
    '01-01', '02-06', '02-22', '04-14', '04-15', '05-03', '06-03',
    '07-28', '08-12', '08-17', '12-06', '12-10', '12-31',
  ]],
]);

export function isCompanyHoliday(group, workDate) {
  const date = new Date(workDate + 'T00:00:00Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== workDate) {
    throw new RangeError('Invalid work date');
  }
  const holidays = companyHolidays.get(group + ':' + workDate.slice(0, 4));
  if (!holidays) throw new RangeError('Company holiday calendar is missing for this group and year');
  return holidays.includes(workDate.slice(5));
}

// Apply only to verified time worked, using the assigned shift work date.
export function workedDayMultiplier(group, workDate) {
  const holiday = isCompanyHoliday(group, workDate);
  if (holiday) return 2;
  const sunday = new Date(workDate + 'T00:00:00Z').getUTCDay() === 0;
  return group === 'office' && sunday ? 2 : 1;
}
