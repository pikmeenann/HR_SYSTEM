export const BUSINESS_TIME_ZONE = 'Asia/Bangkok';

const cutoffDays = new Map([
  ['retail', 20],
  ['office', 25],
]);

function dayText(date) {
  return date.toISOString().slice(0, 10);
}

function parseWorkDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new RangeError('Expected a YYYY-MM-DD work date');
  }
  const date = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(date.getTime()) || dayText(date) !== value) {
    throw new RangeError('Invalid work date');
  }
  return date;
}

const bangkokDate = new Intl.DateTimeFormat('en-GB', {
  timeZone: BUSINESS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
});

export function bangkokWorkDate(instant) {
  if (!(instant instanceof Date) || !Number.isFinite(instant.getTime())) {
    throw new RangeError('Expected a valid Date');
  }
  const parts = Object.fromEntries(bangkokDate.formatToParts(instant).map(({type, value}) => [type, value]));
  return parts.year + '-' + parts.month + '-' + parts.day;
}

// Use the work date assigned by attendance, including for overnight checkout.
export function payrollWindow(group, workDate) {
  const cutoff = cutoffDays.get(group);
  if (cutoff === undefined) throw new RangeError('Unknown payroll group');
  const date = parseWorkDate(workDate);
  const end = new Date(date);
  end.setUTCDate(cutoff);
  if (date.getUTCDate() > cutoff) end.setUTCMonth(end.getUTCMonth() + 1);
  const start = new Date(end);
  start.setUTCMonth(start.getUTCMonth() - 1);
  start.setUTCDate(cutoff + 1);
  return { group, startDate: dayText(start), endDate: dayText(end) };
}
