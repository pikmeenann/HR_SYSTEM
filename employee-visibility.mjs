// Pass roles, employee codes and group assignments loaded by the server.
export function canViewEmployee(viewer, employee, retailManagerCodes) {
  if (!viewer?.employeeCode || !employee?.employeeCode) return false;
  if (viewer.role === 'OWNER') return true;
  if (viewer.employeeCode === employee.employeeCode) return true;
  return viewer.role === 'MANAGER' &&
    employee.group === 'retail' &&
    retailManagerCodes.has(viewer.employeeCode);
}
