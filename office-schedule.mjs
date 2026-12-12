import { isCompanyHoliday } from './company-holidays.mjs';

// Propose a shift for schedule drafting. Published assignments take precedence.
export function defaultOfficeShift(workDate) {
  if (isCompanyHoliday('office', workDate)) return null;
  const date = new Date(workDate + 'T00:00:00Z');
  if (date.getUTCDay() === 0) return null;
  return { workDate, startTime: '07:30', endTime: '16:30', breakMinutes: 60 };
}
