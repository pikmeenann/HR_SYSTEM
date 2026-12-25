import { bangkokWorkDate, payrollWindow } from '../payroll-window.mjs';
import { defaultOfficeShift } from '../office-schedule.mjs';
import { isCompanyHoliday } from '../company-holidays.mjs';
import { attendanceWorkbook } from './attendance-workbook.mjs';

function response(body, status = 200) {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

async function databaseIsReady(env) {
  if (!['staging', 'production'].includes(env.HR_ENVIRONMENT) || !env.HR_DB) return false;
  const row = await env.HR_DB
    .prepare('SELECT name FROM database_environment WHERE id = 1')
    .first();
  return row?.name === env.HR_ENVIRONMENT;
}

const staffOnboardingOnly = env => env.HR_STAFF_ROLLOUT !== 'full';
const deferredStaffOperations = new Set(['my-schedule','attendance-history','leave-list','leave-submit',
  'leave-cancel','checkout-request','attendance-adjustment-list','attendance-adjustment-submit']);

async function readMyEmployee(request, env, operation) {
  const token = /^Bearer ([^\s,]{1,8192})$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!token) return response({ error: 'line_login_required' }, 401);
  const channelId = String(env.LINE_LOGIN_CHANNEL_ID ?? '').trim();
  if (!/^\d+$/.test(channelId) || !await databaseIsReady(env)) {
    return response({ error: 'line_configuration_unavailable' }, 503);
  }

  const verified = await globalThis.fetch('https://api.line.me/oauth2/v2.1/verify', {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id_token: token, client_id: channelId }).toString(),
  }).catch(error => {
    console.warn('LINE verification network failure', { type: error?.name });
    return null;
  });
  if (!verified) return response({ error: 'line_verification_unavailable' }, 503);
  if (verified.status === 400 || verified.status === 401) {
    return response({ error: 'line_login_required' }, 401);
  }
  if (!verified.ok) {
    console.warn('LINE verification unavailable', { status: verified.status });
    return response({ error: 'line_verification_unavailable' }, 503);
  }

  const identity = await verified.json();
  if (typeof identity.sub !== 'string' || !identity.sub ||
      identity.aud !== channelId || identity.iss !== 'https://access.line.me' ||
      !Number.isFinite(identity.exp) || identity.exp <= Date.now() / 1000) {
    return response({ error: 'line_login_required' }, 401);
  }

  if (operation === 'pair') {
    const length = Number(request.headers.get('Content-Length'));
    if (length > 256) return response({ error: 'invalid_invite' }, 400);
    const raw = await request.text();
    const code = raw.trim();
    if (raw.length > 256 || !/^[a-f0-9]{32}$/.test(code)) return response({ error: 'invalid_invite' }, 400);
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
    const codeHash = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
    const applied = await env.HR_DB.prepare(
      'UPDATE staging_employee_invites SET claimed_line_user_id = ? WHERE code_hash = ? AND claimed_line_user_id IS NULL AND expires_at > ? AND NOT EXISTS (SELECT 1 FROM employees WHERE line_user_id = ?)'
    ).bind(identity.sub, codeHash, Math.floor(Date.now() / 1000), identity.sub).run();
    if (applied.meta.changes !== 1) return response({ error: 'invalid_or_used_invite' }, 409);
  }

  const staffChangesReady = env.HR_ENVIRONMENT === 'staging' && await applyDueStaffTransfers(env.HR_DB);
  const employee = await env.HR_DB.prepare(
    'SELECT employee_code, payroll_group, role, home_branch_id FROM employees WHERE line_user_id = ? AND active = 1'
  ).bind(identity.sub).first();
  if (operation === 'registration' || operation === 'registration-options') {
    if (employee) return response({ error: 'already_employee' }, 409);
    const disabled = await env.HR_DB.prepare('SELECT 1 FROM employees WHERE line_user_id = ?')
      .bind(identity.sub).first();
    if (disabled || await hasResignedLegacyIdentity(env.HR_DB, identity.sub)) {
      return response({ error: 'employee_access_disabled' }, 403);
    }
    return applicationRequest(request, env.HR_DB, identity.sub, operation);
  }
  if (!employee) return response({ error: 'employee_access_required' }, 403);
  if (staffOnboardingOnly(env) && deferredStaffOperations.has(operation) &&
    operation !== 'checkout-request' && (employee.role === 'STAFF' || (employee.role === 'MANAGER' && ['my-schedule','attendance-history','leave-list','leave-submit','leave-cancel'].includes(operation)))) {
    return response({error:'employee_feature_not_available'},403);
  }
  if (operation === 'legacy-roster-preview') {
    if (employee.role !== "OWNER" || !await canPreviewLegacyRoster(env, employee, identity.sub)) return response({ error: 'review_access_required' }, 403);
    return response({ employees: await readLegacyRoster(env.HR_DB) });
  }
  if (operation === 'attendance-history') return attendanceHistory(request, env.HR_DB, employee);
  if (['self-profile','profile-submit','profile-queue','profile-decision'].includes(operation)) return employeeProfile(request, env, employee, identity.sub, operation);
  if (operation === 'my-schedule') return readMySchedule(request, env.HR_DB, employee);
  if (operation?.startsWith('attendance-adjustment-')) return attendanceAdjustments(request, env, employee, identity.sub, operation);
  if (operation === 'monthly-shifts' || operation === 'save-monthly-shifts') return monthlyShifts(request, env, employee, operation, identity.sub);
  if (operation === 'publish-shift') return publishShift(request, env, employee);
  if (operation?.startsWith('leave-')) return manageLeave(request, env, employee, operation);
  if (operation === 'team-attendance') return teamAttendance(request, env, employee, identity.sub);
  if (operation === 'team-attendance-people') return teamAttendancePeople(request, env, employee, identity.sub);
  if (operation === 'team-attendance-calendar') return teamAttendanceCalendar(request, env, employee, identity.sub);
  if (operation === 'team-attendance-export') return teamAttendanceExport(request, env, employee, identity.sub);
  if (operation === 'staff-finances' || operation === 'save-staff-finances') return staffFinances(request, env, employee, identity.sub, operation);
  if (operation === 'staff-directory') return staffDirectory(env, employee, identity.sub, new URL(request.url).searchParams.get('purpose') === 'shifts');
  if (operation === 'staff-detail' || operation === 'staff-document') return staffDetail(request, env, employee, operation, identity.sub);
  if (operation === 'company-notices') return companyNotices(env, employee);
  if (operation === 'legacy-employee-record') return legacyEmployeeRecord(request, env, employee, identity.sub);
  if (operation === 'legacy-attendance-history') return legacyAttendanceHistory(request, env, employee, identity.sub);
  if (operation === 'staff-attendance-photo') return staffAttendancePhoto(request, env, employee);
  if (operation === 'staff-change') return changeStaffEmployment(request, env, employee, identity.sub);
  if (operation === 'set-leave-approver') return setLeaveApprover(request, env, employee);
  if (operation === 'promote-office-manager') return promoteOfficeManager(request, env, employee);
  if (operation === 'staff-access') return changeStaffAccess(request, env, employee);
  if (operation === 'application-list' || operation === 'application-decision' || operation === 'application-document') {
    return reviewApplications(request, env, employee, operation);
  }
  if (operation === 'office-break') return officeBreak(request, env, employee);
  if (operation === 'attendance') return recordTestAttendance(request, env.HR_DB, employee, identity.sub,
    isScopedManager(env, employee), staffChangesReady);
  if (operation === 'checkout-request') return requestCheckout(request, env.HR_DB, employee, staffOnboardingOnly(env), isScopedManager(env, employee));
  if (operation === 'review-list' || operation === 'review-checkout') {
    return reviewCheckout(request, env, employee, operation === 'review-list');
  }
  if (env.HR_ENVIRONMENT === 'staging' && employee.employee_code.startsWith('TEST-')) {
    const latest = await env.HR_DB.prepare(
      'SELECT action, recorded_at, work_date FROM attendance_events WHERE employee_code = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 1'
    ).bind(employee.employee_code).first();
    const openCheckIn = latest?.action === 'CHECK_IN' ? latest.recorded_at : null;
    const serverNow = Date.now();
    const workDate = bangkokWorkDate(new Date(serverNow));
    let officeSchedule = null;
    if (employee.payroll_group === 'office') {
      try {
        const shift = defaultOfficeShift(workDate);
        officeSchedule = shift ? { kind: 'standard', ...shift } : { kind: 'no_default_shift' };
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        officeSchedule = { kind: 'calendar_unavailable' };
      }
    }
    const missed = await missedCheckout(env.HR_DB, employee, workDate);
    return response({ employee, openCheckIn, missed, latestAttendance: latest ?? null, officeSchedule, serverNow,
      canManageStaff: canManageTestStaff(env, employee), canPreviewRoster: await canReadLegacyTeam(env, employee, identity.sub) });
  }
  return response({ employee });
}

const registrationAddressFields = [
  {
    "key": "house",
    "limit": 35,
    "labels": {
      "th": "เลขที่",
      "en": "House number",
      "lo": "ເລກທີ່",
      "my": "အိမ်အမှတ်"
    }
  },
  {
    "key": "village",
    "limit": 18,
    "labels": {
      "th": "หมู่",
      "en": "Moo / Village number",
      "lo": "ໝູ່",
      "my": "အုပ်စု / ရွာအမှတ်"
    }
  },
  {
    "key": "building",
    "limit": 80,
    "labels": {
      "th": "อาคาร / ตึก / คอนโด",
      "en": "Building / Condo",
      "lo": "ອາຄານ / ຄອນໂດ",
      "my": "အဆောက်အအုံ / ကွန်ဒို"
    }
  },
  {
    "key": "alley",
    "limit": 58,
    "labels": {
      "th": "ซอย",
      "en": "Soi / Alley",
      "lo": "ຊອຍ",
      "my": "လမ်းသွယ်"
    }
  },
  {
    "key": "road",
    "limit": 58,
    "labels": {
      "th": "ถนน",
      "en": "Road",
      "lo": "ຖະໜົນ",
      "my": "လမ်း"
    }
  },
  {
    "key": "subdistrict",
    "limit": 60,
    "labels": {
      "th": "แขวง / ตำบล",
      "en": "Subdistrict",
      "lo": "ຕາແສງ",
      "my": "ရပ်ကွက် / အုပ်စု"
    }
  },
  {
    "key": "district",
    "limit": 60,
    "labels": {
      "th": "เขต / อำเภอ",
      "en": "District",
      "lo": "ເມືອງ",
      "my": "မြို့နယ်"
    }
  },
  {
    "key": "province",
    "limit": 60,
    "labels": {
      "th": "จังหวัด",
      "en": "Province",
      "lo": "ແຂວງ",
      "my": "ပြည်နယ် / တိုင်း"
    }
  },
  {
    "key": "postal",
    "limit": 5,
    "labels": {
      "th": "รหัสไปรษณีย์",
      "en": "Postal code",
      "lo": "ລະຫັດໄປສະນີ",
      "my": "စာပို့သင်္ကေတ"
    }
  }
];

const registrationStrings = {
  "th": {
    "title": "สมัครพนักงานใหม่",
    "nationality": "สัญชาติ",
    "pickNationality": "เลือกสัญชาติ",
    "branch": "สังกัด",
    "pickBranch": "เลือกสาขา",
    "office": "ออฟฟิศ",
    "pikmee": "หน้าร้าน · พิคมี",
    "cado": "หน้าร้าน · คาโด้",
    "first": "ชื่อ",
    "last": "นามสกุล",
    "nick": "ชื่อเล่น",
    "gender": "เพศ",
    "pickGender": "เลือกเพศ",
    "man": "ชาย",
    "woman": "หญิง",
    "lgbtq": "LGBTQ",
    "birth": "วันเดือนปีเกิด",
    "mobile": "เบอร์มือถือ",
    "address": "ที่อยู่ที่ติดต่อได้",
    "document": "ประเภทเอกสาร",
    "pickDocument": "เลือกประเภท",
    "idCard": "บัตรประชาชน",
    "passport": "หนังสือเดินทาง",
    "attachment": "แนบเอกสาร",
    "fileHint": "รองรับ JPG, PNG และ PDF ขนาดไม่เกิน 750 KB",
    "submit": "ส่งใบสมัคร",
    "nameHint": "กรอกชื่อ นามสกุล และชื่อเล่นเป็นภาษาไทย",
    "sent": "ส่งใบสมัครแล้ว รอเจ้าหน้าที่ตรวจสอบ",
    "error": "กรุณาตรวจข้อมูลและไฟล์แนบแล้วลองอีกครั้ง",
    "language": "ภาษาของแบบฟอร์ม"
  },
  "en": {
    "title": "Employee application",
    "nationality": "Nationality",
    "pickNationality": "Select nationality",
    "branch": "Work location",
    "pickBranch": "Select branch",
    "office": "Office",
    "pikmee": "Stores · PikMee!",
    "cado": "Stores · CadoCado",
    "first": "First name",
    "last": "Last name",
    "nick": "Nickname",
    "gender": "Gender",
    "pickGender": "Select gender",
    "man": "Man",
    "woman": "Woman",
    "lgbtq": "LGBTQ",
    "birth": "Date of birth",
    "mobile": "Mobile number",
    "address": "Contact address",
    "document": "Document type",
    "pickDocument": "Select document type",
    "idCard": "National ID card",
    "passport": "Passport",
    "attachment": "Attach document",
    "fileHint": "JPG, PNG or PDF up to 750 KB",
    "submit": "Submit application",
    "nameHint": "Enter your first name, last name and nickname in English or Thai only.",
    "sent": "Application submitted. Awaiting review.",
    "error": "Check your details and attachment, then try again.",
    "language": "Form language"
  },
  "lo": {
    "title": "ແບບຟອມສະໝັກພະນັກງານ",
    "nationality": "ສັນຊາດ",
    "pickNationality": "ເລືອກສັນຊາດ",
    "branch": "ສະຖານທີ່ເຮັດວຽກ",
    "pickBranch": "ເລືອກສາຂາ",
    "office": "ຫ້ອງການ",
    "pikmee": "ຮ້ານ · PikMee!",
    "cado": "ຮ້ານ · CadoCado",
    "first": "ຊື່",
    "last": "ນາມສະກຸນ",
    "nick": "ຊື່ຫຼິ້ນ",
    "gender": "ເພດ",
    "pickGender": "ເລືອກເພດ",
    "man": "ຊາຍ",
    "woman": "ຍິງ",
    "lgbtq": "LGBTQ",
    "birth": "ວັນເດືອນປີເກີດ",
    "mobile": "ເບີໂທລະສັບ",
    "address": "ທີ່ຢູ່ຕິດຕໍ່",
    "document": "ປະເພດເອກະສານ",
    "pickDocument": "ເລືອກປະເພດ",
    "idCard": "ບັດປະຈຳຕົວ",
    "passport": "ໜັງສືຜ່ານແດນ",
    "attachment": "ແນບເອກະສານ",
    "fileHint": "ໄຟລ໌ JPG, PNG ຫຼື PDF ບໍ່ເກີນ 750 KB",
    "submit": "ສົ່ງໃບສະໝັກ",
    "nameHint": "ພິມຊື່, ນາມສະກຸນ ແລະຊື່ຫຼິ້ນເປັນພາສາໄທ ຫຼືອັງກິດເທົ່ານັ້ນ.",
    "sent": "ສົ່ງໃບສະໝັກແລ້ວ. ກຳລັງລໍຖ້າການກວດສອບ.",
    "error": "ກວດຂໍ້ມູນ ແລະໄຟລ໌ແນບ ແລ້ວລອງໃໝ່.",
    "language": "ພາສາແບບຟອມ"
  },
  "my": {
    "title": "ဝန်ထမ်းလျှောက်လွှာ",
    "nationality": "နိုင်ငံသား",
    "pickNationality": "နိုင်ငံသား ရွေးပါ",
    "branch": "အလုပ်လုပ်မည့်နေရာ",
    "pickBranch": "ဆိုင်ခွဲ ရွေးပါ",
    "office": "ရုံး",
    "pikmee": "ဆိုင် · PikMee!",
    "cado": "ဆိုင် · CadoCado",
    "first": "အမည်",
    "last": "မျိုးရိုးအမည်",
    "nick": "အိမ်ခေါ်နာမည်",
    "gender": "ကျား/မ",
    "pickGender": "ရွေးပါ",
    "man": "အမျိုးသား",
    "woman": "အမျိုးသမီး",
    "lgbtq": "LGBTQ",
    "birth": "မွေးသက္ကရာဇ်",
    "mobile": "မိုဘိုင်းဖုန်းနံပါတ်",
    "address": "ဆက်သွယ်ရန်လိပ်စာ",
    "document": "စာရွက်စာတမ်းအမျိုးအစား",
    "pickDocument": "အမျိုးအစား ရွေးပါ",
    "idCard": "မှတ်ပုံတင်ကတ်",
    "passport": "နိုင်ငံကူးလက်မှတ်",
    "attachment": "စာရွက်စာတမ်း ပူးတွဲပါ",
    "fileHint": "JPG၊ PNG သို့မဟုတ် PDF၊ အများဆုံး 750 KB",
    "submit": "လျှောက်လွှာ တင်ပါ",
    "nameHint": "အမည်၊ မျိုးရိုးအမည်နှင့် အိမ်ခေါ်နာမည်ကို ထိုင်း သို့မဟုတ် အင်္ဂလိပ်ဖြင့်သာ ရေးပါ။",
    "sent": "လျှောက်လွှာတင်ပြီးပါပြီ။ စစ်ဆေးမှုကို စောင့်ဆိုင်းနေပါသည်။",
    "error": "အချက်အလက်နှင့် ပူးတွဲဖိုင်ကို စစ်ပြီး ထပ်စမ်းပါ။",
    "language": "ဖောင်ဘာသာစကား"
  }
};

async function registrationOptions(db) {
  return (await db.prepare(
    'SELECT option_id,label,employer_code FROM registration_options WHERE active=1 ORDER BY display_order,option_id'
  ).all()).results;
}

async function applicationRequest(request, db, subject, operation) {
  const existing = await db.prepare('SELECT application_id, status FROM employee_applications WHERE line_user_id = ?')
    .bind(subject).first();
  if (existing) return response({ application: existing });
  if (operation === 'registration-options') {
    return response({options:await registrationOptions(db)});
  }
  const reader = request.body?.getReader();
  if (!reader) return response({ error: 'invalid_application' }, 400);
  let length = 0;
  let body = '';
  const decoder = new TextDecoder();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > 1020000) {
      await reader.cancel();
      return response({ error: 'document_too_large' }, 413);
    }
    body += decoder.decode(value, { stream: true });
  }
  let data;
  try { data = JSON.parse(body + decoder.decode()); }
  catch { return response({ error: 'invalid_application' }, 400); }
  const clean = (value) => typeof value === 'string' ? value.trim() : '';
  const mobile = clean(data?.mobile).replace(/[\s()-]/g, '');
  const nationality = clean(data?.nationality);
  const contactAddress = clean(data?.contactAddress);
  if (!contactAddress || contactAddress.length > 500) return response({error:'invalid_address'},400);
  const namePattern = nationality === 'thai' ? /^[\p{Script_Extensions=Thai} .'-]+$/u :
    /^[\p{Script_Extensions=Thai}\p{Script_Extensions=Latin}\p{M} .’'-]+$/u;
  const firstName = clean(data?.firstName);
  const lastName = clean(data?.lastName);
  const nickname = clean(data?.nickname);
  const birthDate = clean(data?.birthDate);
  const gender = clean(data?.gender);
  const option = clean(data?.option);
  if (!/^\+?[0-9]{8,15}$/.test(mobile)) return response({error:'invalid_mobile'},400);
  if (!['thai','lao','myanmar'].includes(nationality) || ![firstName,lastName,nickname].every(value =>
    value.length <= 100 && /\p{L}/u.test(value) && namePattern.test(value))) return response({error:'invalid_name_language'},400);
  if ((gender && !['man', 'woman', 'another'].includes(gender)) ||
      !['id_card', 'passport'].includes(data?.documentType) || !option || option.length > 100) {
    return response({ error: 'invalid_application' }, 400);
  }
  const birth = new Date(birthDate + 'T00:00:00Z');
  if (birthDate && (!/^\d{4}-\d{2}-\d{2}$/.test(birthDate) || !Number.isFinite(birth.getTime()) ||
      birth.toISOString().slice(0, 10) !== birthDate || birthDate > bangkokWorkDate(new Date()))) {
    return response({ error: 'invalid_birth_date' }, 400);
  }
  const base64 = data.documentBase64;
  if (typeof base64 !== 'string' || base64.length > 1000000) return response({ error: 'document_too_large' }, 413);
  let decoded;
  try { decoded = atob(base64); } catch { return response({ error: 'invalid_document' }, 400); }
  const bytes = Uint8Array.from(decoded, value => value.charCodeAt(0));
  const mime = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 ? 'image/jpeg'
    : decoded.startsWith(String.fromCharCode(137) + 'PNG' + String.fromCharCode(13,10,26,10)) ? 'image/png'
    : decoded.startsWith('%PDF-') ? 'application/pdf' : null;
  if (!mime) return response({ error: 'invalid_document' }, 400);

  await db.prepare(
    "INSERT INTO employee_applications (application_id,line_user_id,first_name,last_name,nickname,birth_date,birthday_greeting,gender,option_id,document_type,document_mime,document_bytes,submitted_at,mobile,nationality,contact_address) " +
    "SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM registration_options WHERE option_id = ? AND active = 1) " +
    "AND NOT EXISTS (SELECT 1 FROM employees WHERE line_user_id = ?) ON CONFLICT(line_user_id) DO NOTHING"
  ).bind(crypto.randomUUID(), subject, firstName, lastName, nickname, birthDate || null,
    0, gender || null, option, data.documentType, mime,
    bytes.buffer, new Date().toISOString(), mobile, nationality, contactAddress, option, subject).run();
  const saved = await db.prepare('SELECT application_id, status FROM employee_applications WHERE line_user_id = ?')
    .bind(subject).first();
  return saved ? response({ application: saved }) : response({ error: 'invalid_branch_option' }, 409);
}

function isScopedManager(env, employee) {
  return employee.role === 'MANAGER' && employee.employee_code.startsWith('TEST-') &&
    (employee.payroll_group === 'office' ||
      ['TEST-LEGACY-EMP003','TEST-LEGACY-EMP004'].includes(employee.employee_code) ||
      String(env.HR_RETAIL_MANAGER_CODES ?? '').split(',').some(code => code.trim() === employee.employee_code));
}

function canManageTestStaff(env, reviewer) {
  return (reviewer.role === 'OWNER' && reviewer.employee_code.startsWith('TEST-')) || isScopedManager(env, reviewer);
}

function managementScope(employee) {
  return employee.role === 'OWNER' ? 'all' : employee.payroll_group;
}

function companyNotices(env, employee) {
  if (!canManageTestStaff(env, employee)) return response({error:'review_access_required'},403);
  const holidays = [];
  if (employee.role === 'OWNER' || employee.payroll_group === 'office') {
    holidays.push({title:'วันหยุดนักขัตฤกษ์ · ออฟฟิศ ปี 2570', dates:[
      ['2027-01-01','วันขึ้นปีใหม่'], ['2027-02-06','ตรุษจีน (วันเที่ยว)'], ['2027-02-22','วันมาฆบูชา'],
      ['2027-04-14','วันสงกรานต์'], ['2027-04-15','วันสงกรานต์'], ['2027-05-03','วันหยุดชดเชยวันแรงงานแห่งชาติ'],
      ['2027-06-03','วันเฉลิมพระชนมพรรษาสมเด็จพระนางเจ้าฯ พระบรมราชินี'],
      ['2027-07-28','วันเฉลิมพระชนมพรรษาพระบาทสมเด็จพระเจ้าอยู่หัว'],
      ['2027-08-12','วันแม่แห่งชาติ'], ['2027-08-17','วันหยุดหลังสารทจีน'],
      ['2027-12-06','วันหยุดชดเชยวันพ่อแห่งชาติ'], ['2027-12-10','วันรัฐธรรมนูญ'], ['2027-12-31','วันสิ้นปี'],
    ],lines:['หากมาทำงานในวันที่ระบุ จะได้รับค่าแรง ×2 ตามประกาศออฟฟิศ']});
  }
  if (employee.role === 'OWNER' || employee.payroll_group === 'retail') {
    holidays.push({title:'วันหยุดนักขัตฤกษ์ · หน้าร้าน ปี 2570', dates:[
      ['2027-01-01','วันขึ้นปีใหม่'],
      ['2027-02-03','ตรุษจีน · วันจ่าย (ก่อน 2 วัน)'], ['2027-02-04','ตรุษจีน · วันจ่าย (ก่อน 1 วัน)'],
      ['2027-04-13','วันสงกรานต์'], ['2027-04-14','วันสงกรานต์'], ['2027-04-15','วันสงกรานต์'],
      ['2027-05-01','วันแรงงานแห่งชาติ'],
      ['2027-06-03','วันเฉลิมพระชนมพรรษาสมเด็จพระนางเจ้าฯ พระบรมราชินี'],
      ['2027-07-28','วันเฉลิมพระชนมพรรษาพระบาทสมเด็จพระเจ้าอยู่หัว'],
      ['2027-08-12','วันแม่แห่งชาติ'], ['2027-08-15','วันจ่ายสารทจีน (สารทจีนตรงกับ 16 ส.ค.)'],
      ['2027-12-05','วันพ่อแห่งชาติ'], ['2027-12-31','วันสิ้นปี'],
    ],lines:['หากมาทำงานในวันที่ระบุ จะได้รับค่าแรง ×2 ตามประกาศหน้าร้านพิคมีและคาโด้']});
  }
  return response({notices:[...holidays, {title:'สิทธิ์การลา', topics:[
    ['ลาป่วย','ลาได้เท่าที่ป่วยจริง โดยได้รับค่าจ้างไม่เกิน 30 วันทำงานต่อปี'],
    ['ลาพักร้อน','เมื่อทำงานติดต่อกันครบ 1 ปี มีวันหยุดพักผ่อนประจำปีขั้นต่ำ 6 วันทำงาน จำนวนวันที่บริษัทให้จริงรอยืนยัน'],
    ['ลากิจธุระอันจำเป็น','มีสิทธิลาอย่างน้อย 3 วันทำงานต่อปี โดยได้รับค่าจ้างไม่เกิน 3 วันทำงานต่อปี'],
    ['ลางานศพ / ทำหรือต่อใบขับขี่ / ทำบัตรประชาชน','รอยืนยันว่าจะใช้ลากิจหรือสวัสดิการบริษัท รวมถึงหลักฐานและขั้นตอนแจ้งลา'],
  ], source:'https://lb.mol.go.th/en/labor-protection'}]});
}

const branchPayroll = expression => "CASE WHEN " + expression + " IN ('HQ','OFFICE','TEST-OFFICE') THEN 'office' ELSE 'retail' END";

const legacyStaffOnly = alias => `upper(trim(${alias}.role))='STAFF' AND NOT EXISTS (
  SELECT 1 FROM employees private_account
  WHERE private_account.line_user_id=${alias}.line_uid AND private_account.role IN ('OWNER','MANAGER'))`;
const legacyOwnerVisibility = alias => `((COALESCE(upper(trim(${alias}.role)),'')<>'OWNER' AND NOT EXISTS (
  SELECT 1 FROM employees e WHERE e.line_user_id=${alias}.line_uid AND e.role='OWNER'
)) OR ${alias}.line_uid=?)`;

const legacyOrdinaryEmployee = expression => `EXISTS (SELECT 1 FROM legacy_archive_Employee_Master m
  WHERE m.employee_code=${expression} AND ${legacyStaffOnly('m')})`;

async function canReadLegacyTeam(env, reviewer, subject) {
  if (!canManageTestStaff(env, reviewer)) return false;
  if (reviewer.role === 'OWNER') return canPreviewLegacyRoster(env, reviewer, subject);
  return !!await env.HR_DB.prepare("SELECT 1 FROM sqlite_schema WHERE name='legacy_archive_Employee_Master'").first();
}

async function canPreviewLegacyRoster(env, employee, subject) {
  if (env.HR_ENVIRONMENT !== 'staging' || !employee.employee_code.startsWith('TEST-')) return false;
  const reviewer = await env.HR_DB.prepare(
    'SELECT 1 AS allowed FROM legacy_roster_reviewer WHERE employee_code = ? AND line_user_id = ?'
  ).bind(employee.employee_code, subject).first();
  return reviewer?.allowed === 1;
}

async function legacyShiftsAvailable(db) {
  return (await db.prepare("SELECT 1 AS available FROM sqlite_schema WHERE type='table' AND name='legacy_published_shifts'").first())?.available === 1;
}

async function readMySchedule(request, db, employee) {
  if (!['STAFF','MANAGER'].includes(employee.role) || !employee.employee_code.startsWith('TEST-')) {
    return response({ error: 'test_employee_required' }, 403);
  }
  const selected = new URL(request.url).searchParams.get('month');
  if (selected !== null && !/^\d{4}-(0[1-9]|1[0-2])$/.test(selected)) return response({ error: 'invalid_work_month' }, 400);
  const current = payrollWindow(employee.payroll_group, bangkokWorkDate(new Date()));
  const prior = new Date(Date.parse(current.startDate) - 86400000).toISOString().slice(0, 10);
  const previous = payrollWindow(employee.payroll_group, prior);
  const allowed = [current.endDate.slice(0, 7), previous.endDate.slice(0, 7)];
  if (selected && !allowed.includes(selected)) return response({error:'schedule_period_unavailable'}, 400);
  const period = selected === allowed[1] ? previous : current;
  const { startDate, endDate } = period;
  const month = endDate.slice(0, 7);
  const { results } = await db.prepare(
    'SELECT s.work_date, s.kind, s.starts_at, s.ends_at, s.break_minutes, b.name AS branch_name ' +
    'FROM published_shifts s JOIN branches b ON b.branch_id = s.branch_id ' +
    'WHERE s.employee_code = ? AND s.work_date BETWEEN ? AND ? ORDER BY s.starts_at'
  ).bind(employee.employee_code, startDate, endDate).all();
  if (await legacyShiftsAvailable(db) && await hasArchivedEmployeeMaster(db)) {
    const { results: matches } = await db.prepare(`SELECT a.employee_code FROM legacy_archive_Employee_Master a
      JOIN employees e ON e.line_user_id=a.line_uid WHERE e.employee_code=? LIMIT 2`).bind(employee.employee_code).all();
    if (matches.length === 1) {
      const archived = await db.prepare(`SELECT s.work_date,s.kind,s.starts_at,s.ends_at,s.break_minutes,b.name AS branch_name
        FROM legacy_published_shifts s JOIN branches b ON b.branch_id=s.branch_id
        WHERE s.employee_code=? AND s.work_date BETWEEN ? AND ? ORDER BY s.starts_at`)
        .bind(matches[0].employee_code,startDate,endDate).all();
      const accountDates = new Set(results.map(row => row.work_date));
      results.push(...archived.results.filter(row => !accountDates.has(row.work_date)));
    }
  }
  const published = new Map();
  for (const row of results) {
    if (!published.has(row.work_date)) published.set(row.work_date, []);
    published.get(row.work_date).push(row);
  }
  const office = employee.payroll_group === 'office';
  const { results: leaves } = await db.prepare(
    "SELECT start_date, end_date FROM leave_requests WHERE employee_code = ? AND status = 'APPROVED' " +
    'AND start_date <= ? AND end_date >= ?'
  ).bind(employee.employee_code, endDate, startDate).all();
  const days = [];
  const day = new Date(startDate + 'T00:00:00Z');
  let calendarUnavailable = false;
  while (day.toISOString().slice(0, 10) <= endDate) {
    const workDate = day.toISOString().slice(0, 10);
    const assignments = published.get(workDate);
    if (leaves.some(leave => leave.start_date <= workDate && leave.end_date >= workDate)) {
      days.push({ workDate, kind: 'leave' });
    } else if (assignments) {
      days.push({ workDate, kind: assignments[0].kind === 'off' ? 'off' : 'published',
        shifts: assignments.map(row => ({
          startsAt: new Date(row.starts_at * 1000).toISOString(), endsAt: new Date(row.ends_at * 1000).toISOString(),
          breakMinutes: row.break_minutes, branch: row.branch_name,
        })) });
    } else if (office) {
      try {
        const holiday = isCompanyHoliday('office', workDate);
        const shift = holiday ? null : defaultOfficeShift(workDate);
        days.push(shift ? { kind: 'standard', ...shift } : { workDate, kind: holiday ? 'holiday' : 'sunday' });
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        calendarUnavailable = true;
        days.push({ workDate, kind: 'unpublished' });
      }
    } else {
      days.push({ workDate, kind: 'unpublished' });
    }
    day.setUTCDate(day.getUTCDate() + 1);
  }
  const source = published.size ? 'published' : leaves.length ? 'approved_leave' :
    calendarUnavailable ? 'calendar_unavailable' : office ? 'office_default' : 'unpublished';
  return response({ month, period, days, source, allowed });
}

function shiftValues({ workDate, kind, startTime, endTime, breakMinutes }) {
  const date = new Date(workDate + 'T00:00:00Z');
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== workDate ||
      !['shift', 'off'].includes(kind) ||
      (kind === 'shift' && (!clock.test(startTime) || !clock.test(endTime) || startTime === endTime ||
        !Number.isInteger(breakMinutes) || breakMinutes < 0))) return null;
  const at = time => Date.parse(workDate + 'T' + time + ':00+07:00') / 1000;
  const start = at(kind === 'off' ? '00:00' : startTime);
  const end = kind === 'off' ? start + 86400 : at(endTime) + (endTime < startTime ? 86400 : 0);
  const pause = kind === 'off' ? 0 : breakMinutes;
  return pause * 60 < end - start ? { start, end, pause } : null;
}

async function publishShift(request, env, reviewer) {
  if (!canManageTestStaff(env, reviewer)) return response({ error: 'review_access_required' }, 403);
  const input = await request.json().catch(() => null);
  const { employeeCode, branchId, workDate, kind } = input ?? {};
  const values = shiftValues(input ?? {});
  if (!values || typeof employeeCode !== 'string' || typeof branchId !== 'string') {
    return response({ error: 'invalid_shift' }, 400);
  }
  const { start, end, pause } = values;
  const id = crypto.randomUUID();
  try {
    const result = await env.HR_DB.prepare(
      'INSERT INTO published_shifts (shift_id, employee_code, branch_id, work_date, kind, starts_at, ends_at, break_minutes, published_by) ' +
      "SELECT ?, e.employee_code, b.branch_id, ?, ?, ?, ?, ?, ? FROM employees e JOIN branches b ON b.branch_id = ? " +
      "WHERE e.employee_code = ? AND e.active = 1 AND e.role = 'STAFF' AND e.employee_code GLOB 'TEST-*' " +
      "AND b.branch_id GLOB 'TEST-*' AND ((e.payroll_group = 'office') = (b.branch_id = 'TEST-OFFICE')) " +
      "AND ? IN ('all',e.payroll_group)"
    ).bind(id, workDate, kind, start, end, pause, reviewer.employee_code, branchId, employeeCode,
      managementScope(reviewer)).run();
    if (result.meta.changes !== 1) return response({ error: 'shift_target_unavailable' }, 404);
  } catch (error) {
    if (String(error?.message).includes('shift_overlap')) return response({ error: 'shift_overlap' }, 409);
    throw error;
  }
  return response({ shiftId: id }, 201);
}

async function monthlyShifts(request, env, reviewer, operation, subject) {
  if (!canManageTestStaff(env, reviewer)) return response({ error: 'review_access_required' }, 403);
  const saving = operation === 'save-monthly-shifts';
  const data = saving ? await request.json().catch(() => null) : Object.fromEntries(new URL(request.url).searchParams);
  const { month, employeeCode, changes, source = 'staging' } = data ?? {};
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month ?? '') || typeof employeeCode !== 'string' || !['staging','legacy'].includes(source) ||
    (saving && (!Array.isArray(changes) || !changes.length || changes.length > 31))) {
    return response({ error: 'invalid_shift' }, 400);
  }
  const db = env.HR_DB;
  const legacy = source === 'legacy';
  const table = legacy ? 'legacy_published_shifts' : 'published_shifts';
  let target;
  if (legacy) {
    if (!await canReadLegacyTeam(env, reviewer, subject)) return response({error:'review_access_required'},403);
    if (!await legacyShiftsAvailable(db)) return response({error:'shift_storage_unavailable'},503);
    const directory = await (await staffDirectory(env, reviewer, subject, true)).json();
    const person = directory.legacyEmployees.find(item => item.active && item.employee_code === employeeCode);
    if (person) target = {payroll_group:staffBranchKey(person.home_branch_id) === 'OFFICE' ? 'office' : 'retail'};
    if (target && reviewer.role !== 'OWNER' && reviewer.payroll_group !== target.payroll_group) target = null;
  } else {
    target = await db.prepare(`SELECT payroll_group FROM employees WHERE employee_code=? AND active=1
    AND employee_code GLOB 'TEST-*' AND ? IN ('all',payroll_group)
    AND (role='STAFF' OR (?=1 AND role='MANAGER' AND payroll_group='office'))`)
    .bind(employeeCode, managementScope(reviewer), Number(reviewer.role === 'OWNER')).first();
  }
  if (!target) return response({ error: 'shift_target_unavailable' }, 404);
  const { startDate, endDate } = payrollWindow(target.payroll_group, month + '-01');
  if (!saving) {
    const { results: shifts } = await db.prepare(`SELECT shift_id, work_date, branch_id, kind, starts_at, ends_at, break_minutes
      FROM ${table} WHERE employee_code=? AND work_date BETWEEN ? AND ? ORDER BY work_date, starts_at`)
      .bind(employeeCode, startDate, endDate).all();
    const days = [];
    for (let stamp = Date.parse(startDate); stamp <= Date.parse(endDate); stamp += 86400000) {
      const date = new Date(stamp).toISOString().slice(0, 10);
      let holiday = false;
      try { holiday = isCompanyHoliday(target.payroll_group, date); } catch (error) {
        if (!(error instanceof RangeError)) throw error;
      }
      const officeWorkday = target.payroll_group === 'office' && !holiday && new Date(stamp).getUTCDay() !== 0;
      days.push({date, holiday, officeWorkday});
    }
    return response({ startDate, endDate, shifts, days });
  }
  const allowed = await db.prepare(`SELECT DISTINCT b.branch_id FROM branches b
    JOIN registration_options o ON o.branch_id=b.branch_id AND o.active=1
    WHERE b.branch_id GLOB 'TEST-*'`).all();
  const branches = new Set(allowed.results.filter(row =>
    (row.branch_id === 'TEST-OFFICE') === (target.payroll_group === 'office')).map(row => row.branch_id));
  const dates = new Set();
  const rows = [];
  for (const entry of changes) {
    const { workDate, kind, branchId, expectedId } = entry ?? {};
    const values = kind === 'clear' ? null : shiftValues({...entry, breakMinutes:60});
    if (!validLeaveDate(workDate) || workDate < startDate || workDate > endDate || dates.has(workDate) ||
      (expectedId !== null && (typeof expectedId !== 'string' || !expectedId || expectedId.length > 100)) ||
      (kind === 'clear' ? !expectedId : !values || !branches.has(branchId))) {
      return response({ error: 'invalid_shift', workDate }, 400);
    }
    dates.add(workDate);
    rows.push({ id:crypto.randomUUID(), expectedId, workDate, kind, branchId, ...values });
  }
  const payload = JSON.stringify(rows);
  const shiftInput = `WITH input AS (SELECT json_extract(value,'$.id') AS id,
    json_extract(value,'$.expectedId') AS old_id, json_extract(value,'$.workDate') AS work_date,
    json_extract(value,'$.kind') AS kind, json_extract(value,'$.branchId') AS branch_id,
    json_extract(value,'$.start') AS starts_at, json_extract(value,'$.end') AS ends_at,
    json_extract(value,'$.pause') AS pause FROM json_each(?))`;
  try {
    // A failed version or scope check violates the shift's required ID and rolls back the batch.
    await db.batch([
      db.prepare(shiftInput + ` INSERT INTO ${table}
        SELECT NULL, e.employee_code, e.home_branch_id, '', 'off', 0, 1, 0, ?
        FROM ${legacy ? "(SELECT employee_code,'TEST-OFFICE' AS home_branch_id,active,'STAFF' AS role,? AS payroll_group FROM legacy_roster_preview)" : 'employees'} e
        WHERE e.employee_code=? AND (e.active<>1 OR (e.role<>'STAFF' AND NOT (?=1 AND e.role='MANAGER' AND e.payroll_group='office')) OR e.payroll_group<>?
          OR EXISTS (SELECT 1 FROM input i WHERE
            (SELECT count(*) FROM ${table} p WHERE p.employee_code=e.employee_code AND p.work_date=i.work_date)
              <> CASE WHEN i.old_id IS NULL THEN 0 ELSE 1 END
            OR (i.old_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${table} p
              WHERE p.employee_code=e.employee_code AND p.work_date=i.work_date AND p.shift_id=i.old_id))))`)
        .bind(payload, reviewer.employee_code, ...(legacy ? [target.payroll_group] : []), employeeCode, Number(reviewer.role === 'OWNER'), target.payroll_group),
      db.prepare(shiftInput + ` DELETE FROM ${table} WHERE employee_code=? AND shift_id IN (SELECT old_id FROM input)`)
        .bind(payload, employeeCode),
      db.prepare(shiftInput + ` INSERT INTO ${table}
        SELECT id, ?, branch_id, work_date, kind, starts_at, ends_at, pause, ? FROM input WHERE kind<>'clear'`)
        .bind(payload, employeeCode, reviewer.employee_code),
    ]);
  } catch (error) {
    const message = String(error?.message);
    if (message.includes('shift_overlap')) return response({ error: 'shift_overlap' }, 409);
    if (message.includes('published_shifts.shift_id') || message.includes('FOREIGN KEY constraint')) {
      return response({ error: 'shift_changed' }, 409);
    }
    throw error;
  }
  return response({ saved: dates.size });
}

function validLeaveDate(date) {
  if (typeof date !== 'string') return false;
  const parsed = new Date(date + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

const leaveChargeForYear = `CASE
  WHEN CAST(substr(r.start_date,1,4) AS INTEGER) = g.leave_year THEN r.charged_days
  WHEN CAST(substr(r.end_date,1,4) AS INTEGER) = g.leave_year THEN r.charged_days_end_year
END`;

function validLeaveCharge(days) {
  return Number.isInteger(days) && days >= 0 && days <= 366;
}

async function manageLeave(request, env, viewer, operation) {
  const db = env.HR_DB;
  const review = operation === 'leave-queue' || operation === 'leave-decision';
  if (review ? !canManageTestStaff(env, viewer) :
    !((viewer.role === 'STAFF' && viewer.employee_code.startsWith('TEST-')) || isScopedManager(env, viewer))) {
    return response({ error: 'leave_access_required' }, 403);
  }
  if (operation === 'leave-list') {
    const { results: requests } = await db.prepare(
      'SELECT request_id, leave_type, start_date, end_date, status, charged_days, charged_days_end_year FROM leave_requests ' +
      'WHERE employee_code = ? ORDER BY submitted_at DESC LIMIT 100'
    ).bind(viewer.employee_code).all();
    const year = Number(bangkokWorkDate(new Date()).slice(0, 4));
    const { results: balances } = await db.prepare(
      'SELECT g.leave_type, g.granted_days, g.granted_days - COALESCE(SUM(' + leaveChargeForYear + '), 0) AS remaining_days ' +
      'FROM leave_entitlements g LEFT JOIN leave_requests r ON r.employee_code = g.employee_code ' +
      "AND r.leave_type = g.leave_type AND r.status = 'APPROVED' " +
      'WHERE g.employee_code = ? AND g.leave_year = ? GROUP BY g.leave_type, g.granted_days'
    ).bind(viewer.employee_code, year).all();
    return response({ requests, balances, year });
  }
  if (operation === 'leave-queue') {
    const year = Number(bangkokWorkDate(new Date()).slice(0, 4));
    const { results } = await db.prepare(`WITH pending AS (
      SELECT r.request_id, r.employee_code, r.leave_type, r.start_date, r.end_date, r.reason, r.submitted_at,
        a.first_name, a.last_name, a.nickname, b.name AS branch_name
      FROM leave_requests r JOIN employees e ON e.employee_code=r.employee_code
      JOIN branches b ON b.branch_id=e.home_branch_id
      LEFT JOIN employee_applications a ON e.employee_code='TEST-APP-' || a.application_id
      WHERE r.status='PENDING' AND e.employee_code GLOB 'TEST-*' AND (?='all' OR (e.payroll_group=? AND e.role='STAFF' AND (e.payroll_group<>'office' OR e.leave_owner_only=0)))
      ORDER BY r.submitted_at LIMIT 100
    ), years AS (
      SELECT request_id, employee_code, ? AS leave_year FROM pending
      UNION SELECT request_id, employee_code, CAST(substr(start_date,1,4) AS INTEGER) FROM pending
      UNION SELECT request_id, employee_code, CAST(substr(end_date,1,4) AS INTEGER) FROM pending
    ), types(leave_type) AS (VALUES ('SICK'),('VACATION'),('OTHER'))
    SELECT p.*, (SELECT json_group_array(json_object('year', y.leave_year, 'leave_type', t.leave_type,
       'granted_days', g.granted_days, 'used_days', COALESCE((
         SELECT SUM(${leaveChargeForYear.replaceAll('g.leave_year', 'y.leave_year')}) FROM leave_requests r
         WHERE r.employee_code=y.employee_code AND r.leave_type=t.leave_type AND r.status='APPROVED'
       ),0)))
       FROM years y CROSS JOIN types t LEFT JOIN leave_entitlements g
         ON g.employee_code=y.employee_code AND g.leave_year=y.leave_year AND g.leave_type=t.leave_type
       WHERE y.request_id=p.request_id) AS usage_json
    FROM pending p ORDER BY p.submitted_at`).bind(managementScope(viewer), managementScope(viewer), year).all();
    return response({ year, requests: results.map(({ usage_json, ...row }) => ({ ...row, usage: JSON.parse(usage_json) })) });
  }
  const data = await request.json().catch(() => null);
  if (operation === 'leave-submit') {
    const { type, start, end } = data ?? {};
    const reason = typeof data?.reason === 'string' ? data.reason.trim() : '';
    if (!['SICK', 'VACATION', 'OTHER'].includes(type) || !validLeaveDate(start) || !validLeaveDate(end) ||
      end < start || Number(end.slice(0, 4)) - Number(start.slice(0, 4)) > 1 || reason.length > 500 ||
      (type !== 'VACATION' && !reason)) return response({ error: 'invalid_leave' }, 400);
    const result = await db.prepare(
      'INSERT INTO leave_requests (request_id,employee_code,leave_type,start_date,end_date,reason,submitted_at) ' +
      'SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM leave_requests WHERE employee_code = ? ' +
      "AND status IN ('PENDING','APPROVED') AND start_date <= ? AND end_date >= ?)"
    ).bind(crypto.randomUUID(), viewer.employee_code, type, start, end, reason, new Date().toISOString(),
      viewer.employee_code, end, start).run();
    return result.meta.changes ? response({ status: 'PENDING' }, 201) : response({ error: 'leave_overlap' }, 409);
  }
  if (typeof data?.id !== 'string') return response({ error: 'invalid_leave' }, 400);
  if (operation === 'leave-cancel') {
    const result = await db.prepare(
      "UPDATE leave_requests SET status = 'CANCELLED' WHERE request_id = ? AND employee_code = ? AND status IN ('PENDING','APPROVED')"
    ).bind(data.id, viewer.employee_code).run();
    return result.meta.changes ? response({ status: 'CANCELLED' }) : response({ error: 'leave_conflict' }, 409);
  }
  const { decision, days, endYearDays = null } = data;
  if (!['APPROVED', 'REJECTED'].includes(decision) || (decision === 'APPROVED' &&
    (!validLeaveCharge(days) || (endYearDays !== null && !validLeaveCharge(endYearDays))))) {
    return response({ error: 'invalid_leave' }, 400);
  }
  const charge = decision === 'APPROVED' ? days : null;
  const result = await db.prepare(
    `WITH input(decision, first_charge, end_charge) AS (VALUES (?, ?, ?))
    UPDATE leave_requests AS target
    SET status = decision, charged_days = first_charge, charged_days_end_year = end_charge,
        reviewed_by = ?, reviewed_at = ?
    FROM input
    WHERE target.request_id = ? AND target.status = 'PENDING'
      AND EXISTS (SELECT 1 FROM employees e WHERE e.employee_code = target.employee_code
        AND e.employee_code GLOB 'TEST-*' AND (?='all' OR (e.payroll_group=? AND e.role='STAFF' AND (e.payroll_group<>'office' OR e.leave_owner_only=0))))
      AND (decision = 'REJECTED' OR (
        (end_charge IS NOT NULL) = (substr(target.start_date,1,4) <> substr(target.end_date,1,4))
        AND first_charge <= julianday(min(target.end_date, substr(target.start_date,1,4) || '-12-31'))
          - julianday(target.start_date) + 1
        AND (end_charge IS NULL OR end_charge <= julianday(target.end_date)
          - julianday(substr(target.end_date,1,4) || '-01-01') + 1)
        AND NOT EXISTS (
          SELECT 1 FROM (
            SELECT CAST(substr(target.start_date,1,4) AS INTEGER) AS charge_year, first_charge AS days
            UNION ALL SELECT CAST(substr(target.end_date,1,4) AS INTEGER), end_charge WHERE end_charge IS NOT NULL
          ) charges WHERE NOT EXISTS (
            SELECT 1 FROM leave_entitlements g WHERE g.employee_code = target.employee_code
              AND g.leave_type = target.leave_type AND g.leave_year = charges.charge_year
              AND g.granted_days >= charges.days + COALESCE((
                SELECT SUM(${leaveChargeForYear}) FROM leave_requests r WHERE r.employee_code = g.employee_code
                  AND r.leave_type = g.leave_type AND r.status = 'APPROVED'
              ), 0)
          )
        )
      ))`
  ).bind(decision, charge, decision === 'APPROVED' ? endYearDays : null, viewer.employee_code,
    new Date().toISOString(), data.id, managementScope(viewer), managementScope(viewer)).run();
  return result.meta.changes ? response({ status: decision }) : response({ error: 'leave_conflict_or_balance' }, 409);
}

const profileFields = ['first_name','last_name','nickname','birth_date','identity_type','identity_number',
  'bank_name','bank_account_no','registered_address','current_address','same_address'];

async function profileBaseline(db, subject) {
  const application = await db.prepare(`SELECT first_name,last_name,nickname,birth_date FROM employee_applications
    WHERE line_user_id=? AND status='APPROVED'`).bind(subject).first();
  const profile = {...application};
  if (!await hasArchivedEmployeeMaster(db)) return {profile, legacyCode:null};
  const schema = await db.prepare("SELECT count(*)=2 AS ready FROM pragma_table_info('legacy_archive_Employee_Master') WHERE name IN ('national_id','passport_no')").first();
  if (schema?.ready !== 1) return {profile, legacyCode:null};
  const rows = await db.prepare(`SELECT e.employee_code,e.first_name,e.last_name,e.nickname,e.birth_date,e.national_id,e.passport_no,
      (SELECT registered_address FROM legacy_archive_Employee_Contact c WHERE c.employee_code=e.employee_code ORDER BY _source_row DESC LIMIT 1) AS registered_address,
      (SELECT current_address FROM legacy_archive_Employee_Contact c WHERE c.employee_code=e.employee_code ORDER BY _source_row DESC LIMIT 1) AS current_address,
      (SELECT bank_name FROM legacy_archive_Employee_Payroll_Profile p WHERE p.employee_code=e.employee_code ORDER BY _source_row DESC LIMIT 1) AS bank_name,
      (SELECT bank_account_no FROM legacy_archive_Employee_Payroll_Profile p WHERE p.employee_code=e.employee_code ORDER BY _source_row DESC LIMIT 1) AS bank_account_no
    FROM legacy_archive_Employee_Master e WHERE e.line_uid=? AND length(trim(e.line_uid))>0 LIMIT 2`).bind(subject).all();
  if (rows.results.length !== 1) return {profile, legacyCode:null};
  const row = rows.results[0];
  for (const key of profileFields) if (row[key] != null && row[key] !== '') profile[key] = String(row[key]);
  profile.birth_date = profile.birth_date?.slice(0, 10);
  profile.identity_type = row.national_id ? 'national_id' : row.passport_no ? 'passport' : '';
  profile.identity_number = String(row.national_id || row.passport_no || '');
  profile.same_address = !!profile.registered_address && profile.registered_address === profile.current_address;
  return {profile, legacyCode:row.employee_code};
}

async function employeeLateness(db, employee, today, legacyCode) {
  const start = today.slice(0,4) + '-01-01';
  const tables = await attendanceReportingTables(db);
  const recorded = await db.prepare(`SELECT work_date,min(recorded_at) AS first_in FROM ${tables.staging}
    WHERE employee_code=? AND work_date BETWEEN ? AND ? AND action='CHECK_IN' GROUP BY work_date`)
    .bind(employee.employee_code,start,today).all();
  const checks = new Map(recorded.results.map(row => [row.work_date, Date.parse(row.first_in)]));
  let archivedSchedule = new Map();
  if (legacyCode) {
    const { results } = await db.prepare(`SELECT substr(date,1,10) AS day,strftime('%Y-%m-%dT%H:%M:%fZ',min(datetime),'-7 hours') AS first_in
      FROM ${tables.legacy} WHERE employee_code=? AND date>=? AND date<date(?,'+1 day') AND check_type='CHECK_IN'
      GROUP BY substr(date,1,10)`).bind(legacyCode,start,today).all();
    for (const row of results) if (!checks.has(row.day)) checks.set(row.day, Date.parse(row.first_in));
    const archive = await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='legacy_archive_Attendance_Summary'").first();
    if (archive) {
      const { results } = await db.prepare(`SELECT substr(date,1,10) AS day,max(CAST(late_minutes AS REAL)) AS minutes
        FROM legacy_archive_Attendance_Summary WHERE employee_code=? AND date>=? AND date<date(?,'+1 day')
          AND late_minutes IS NOT NULL AND scheduled_in IS NOT NULL GROUP BY substr(date,1,10)`)
        .bind(legacyCode,start,today).all();
      archivedSchedule = new Map(results.map(row => [row.day,row.minutes]));
    }
  }
  const { results: published } = await db.prepare(`SELECT work_date, min(CASE WHEN kind='shift' THEN starts_at END) AS scheduled
    FROM published_shifts WHERE employee_code=? AND work_date BETWEEN ? AND ? GROUP BY work_date`)
    .bind(employee.employee_code,start,today).all();
  const days = new Map(published.map(row => [row.work_date,row.scheduled]));
  const history = [];
  let withoutSchedule = 0;
  for (const [date, checkIn] of checks) {
    let expected = days.get(date) == null ? null : days.get(date) * 1000;
    if (!days.has(date) && !archivedSchedule.has(date) && employee.payroll_group === 'office') {
      try {
        const shift = defaultOfficeShift(date);
        if (shift) expected = Date.parse(date + 'T' + shift.startTime + ':00+07:00');
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
      }
    }
    if (expected === null && archivedSchedule.has(date) && Number.isFinite(checkIn)) {
      const minutes = archivedSchedule.get(date);
      if (minutes >= 1) history.push({date, minutes, checkIn:new Date(checkIn).toISOString()});
    } else if (expected !== null && Number.isFinite(checkIn)) {
      const minutes = Math.floor((checkIn - expected) / 60000);
      if (minutes >= 1) history.push({date, minutes, checkIn:new Date(checkIn).toISOString(), scheduled:new Date(expected).toISOString()});
    } else if (!days.has(date)) withoutSchedule++;
  }
  history.sort((a,b) => b.date.localeCompare(a.date));
  return {start,end:today,count:history.length,withoutSchedule,history};
}

async function approvedRegistrationProfile(db, employeeCode) {
  const row = await db.prepare("SELECT profile_json FROM profile_changes WHERE employee_code=? AND status='APPROVED' AND json_extract(profile_json,'$.registration_only')=1 ORDER BY rowid DESC LIMIT 1").bind(employeeCode).first();
  return row ? JSON.parse(row.profile_json) : null;
}

async function employeeProfile(request, env, employee, subject, operation) {
  const review = operation === 'profile-queue' || operation === 'profile-decision';
  if (env.HR_ENVIRONMENT !== 'staging' || (review ? employee.role !== 'OWNER' || !canManageTestStaff(env, employee) :
    !employee.employee_code.startsWith('TEST-') || (employee.role !== 'STAFF' && !isScopedManager(env, employee)))) {
    return response({error:'profile_access_required'},403);
  }
  const db = env.HR_DB;
  const available = !!await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='profile_changes'").first();
  const registrationOnly = !review && staffOnboardingOnly(env);
  if (operation === 'self-profile' && registrationOnly) {
    const registration = await db.prepare(`SELECT a.first_name,a.last_name,a.nickname,a.birth_date,a.gender,
      a.birthday_greeting,a.mobile,a.contact_address,a.nationality,a.document_type,o.label AS branch_name
      FROM employee_applications a JOIN registration_options o ON o.option_id=a.option_id
      WHERE a.line_user_id=? AND a.status='APPROVED'`).bind(subject).first();
    const approved = available ? await approvedRegistrationProfile(db,employee.employee_code) : null;
    const recent = available ? await db.prepare("SELECT status FROM profile_changes WHERE employee_code=? ORDER BY rowid DESC LIMIT 1").bind(employee.employee_code).first() : null;
    return response({registrationOnly,available,recent,registration:approved ? {...registration,...approved} : registration ?? null});
  }
  if (operation === 'profile-queue') {
    const pending = available ? (await db.prepare("SELECT request_id,employee_code,profile_json,submitted_at FROM profile_changes WHERE status='PENDING' ORDER BY submitted_at").all()).results : [];
    return response({available,pending:pending.map(({profile_json,...item}) => ({...item,profile:JSON.parse(profile_json)}))});
  }
  if (operation === 'self-profile') {
    const {profile,legacyCode} = await profileBaseline(db,subject);
    const latest = available ? await db.prepare("SELECT profile_json FROM profile_changes WHERE employee_code=? AND status='APPROVED' AND json_extract(profile_json,'$.registration_only') IS NULL ORDER BY rowid DESC LIMIT 1")
      .bind(employee.employee_code).first() : null;
    const recent = available ? await db.prepare("SELECT status,submitted_at FROM profile_changes WHERE employee_code=? ORDER BY rowid DESC LIMIT 1")
      .bind(employee.employee_code).first() : null;
    const lateness = await employeeLateness(db,employee,bangkokWorkDate(new Date()),legacyCode);
    return response({available,employeeCode:legacyCode ?? employee.employee_code,profile:latest ? JSON.parse(latest.profile_json) : profile,recent,lateness});
  }
  if (!available) return response({error:'profile_unavailable'},503);
  const body = await request.json().catch(() => null);
  if (operation === 'profile-decision') {
    if (typeof body?.id !== 'string' || !['APPROVED','REJECTED'].includes(body.decision)) return response({error:'invalid_profile'},400);
    const result = await db.prepare("UPDATE profile_changes SET status=?,reviewed_by=?,reviewed_at=? WHERE request_id=? AND status='PENDING'")
      .bind(body.decision,employee.employee_code,new Date().toISOString(),body.id).run();
    return result.meta.changes ? response({status:body.decision}) : response({error:'profile_conflict'},409);
  }
  const raw = body?.profile;
  if (registrationOnly) {
    const fields = ['first_name','last_name','nickname','birth_date','gender'];
    if (!raw || !fields.every(key => typeof raw[key] === 'string' && raw[key].trim().length <= 120) ||
      !raw.first_name.trim() || !raw.last_name.trim() ||
      (raw.birth_date && (!validLeaveDate(raw.birth_date) || raw.birth_date > bangkokWorkDate(new Date()))) ||
      !['','man','woman','another'].includes(raw.gender) || typeof raw.birthday_greeting !== 'boolean') {
      return response({error:'invalid_profile'},400);
    }
    const profile = Object.fromEntries(fields.map(key => [key,raw[key].trim()]));
    return submitProfileChange(db,employee.employee_code,{...profile,registration_only:1,birthday_greeting:Number(raw.birthday_greeting)});
  }
  if (!raw || typeof raw.same_address !== 'boolean') return response({error:'invalid_profile'},400);
  const profile = {same_address:raw.same_address};
  for (const key of profileFields) {
    if (key === 'same_address') continue;
    if (typeof raw[key] !== 'string' || raw[key].trim().length > (key.endsWith('_address') ? 500 : 120)) {
      return response({error:'invalid_profile'},400);
    }
    profile[key] = raw[key].trim();
  }
  if (profile.same_address) profile.current_address = profile.registered_address;
  if (!profile.first_name || !profile.last_name || (profile.birth_date &&
    (!validLeaveDate(profile.birth_date) || profile.birth_date > bangkokWorkDate(new Date()))) ||
    !['','national_id','passport'].includes(profile.identity_type) ||
    Boolean(profile.identity_type) !== Boolean(profile.identity_number) ||
    (profile.identity_type === 'national_id' && !/^[0-9]{13}$/.test(profile.identity_number)) ||
    Boolean(profile.bank_name) !== Boolean(profile.bank_account_no)) return response({error:'invalid_profile'},400);
  return submitProfileChange(db,employee.employee_code,profile);
}

async function submitProfileChange(db,employeeCode,profile) {
  const result = await db.prepare(`INSERT INTO profile_changes (request_id,employee_code,profile_json,submitted_at)
    SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM profile_changes WHERE employee_code=? AND status='PENDING')`)
    .bind(crypto.randomUUID(),employeeCode,JSON.stringify(profile),new Date().toISOString(),employeeCode).run();
  return result.meta.changes ? response({status:'PENDING'},201) : response({error:'profile_conflict'},409);
}

async function attendanceHistory(request, db, employee) {
  if (!employee.employee_code.startsWith('TEST-')) return response({ error: 'test_employee_required' }, 403);
  const selected = new URL(request.url).searchParams.get('date') ?? bangkokWorkDate(new Date());
  let period;
  try {
    period = payrollWindow(employee.payroll_group, selected);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return response({ error: 'invalid_work_date' }, 400);
  }
  const tables = await attendanceReportingTables(db);
  const { results } = await db.prepare(
    `SELECT e.action, e.work_date, e.recorded_at,
      CASE WHEN ?=1 THEN (SELECT CASE WHEN a.latitude IS NOT NULL
        AND (b.branch_id GLOB 'TEST-P *' OR b.branch_id GLOB 'TEST-C *') THEN 'ใกล้ ' || b.name ELSE 'ไม่ระบุตำแหน่งสาขา' END
        FROM attendance_events a WHERE a.event_id=e.event_id) ELSE b.name END AS branch_name,
      e.event_id GLOB 'ADJUSTMENT-*' AS approved_adjustment FROM ${tables.staging} e ` +
    'JOIN branches b ON b.branch_id = e.branch_id WHERE e.employee_code = ? AND e.work_date BETWEEN ? AND ? ' +
    'ORDER BY e.work_date DESC, e.recorded_at DESC'
  ).bind(Number(employee.role === 'MANAGER'), employee.employee_code, period.startDate, period.endDate).all();
  const archiveEvents = [];
  if (['STAFF','MANAGER'].includes(employee.role) && await hasArchivedEmployeeMaster(db)) {
    const { results: found } = await db.prepare(`SELECT a.employee_code FROM legacy_archive_Employee_Master a
      JOIN employees e ON e.line_user_id=a.line_uid WHERE e.employee_code=? AND length(trim(a.line_uid))>0 LIMIT 2`)
      .bind(employee.employee_code).all();
    if (found.length === 1) {
      const {results: rows} = await db.prepare(`SELECT a.check_type AS action,substr(a.date,1,10) AS work_date,
          strftime('%Y-%m-%dT%H:%M:%fZ',a.datetime,'-7 hours') AS recorded_at,
          COALESCE(b.branch_name,a.branch_id) AS branch_name,${tables.legacyApproval} AS approved_adjustment
        FROM ${tables.legacy} a LEFT JOIN legacy_archive_Branches b ON b.branch_id=a.branch_id
        WHERE a.employee_code=? AND a.date>=? AND a.date<date(?,'+1 day')`)
        .bind(found[0].employee_code,period.startDate,period.endDate).all();
      const covered = new Set(results.map(row => row.work_date + ':' + row.action));
      archiveEvents.push(...rows.filter(row => row.recorded_at && !covered.has(row.work_date + ':' + row.action)));
    }
  }
  const { results: leaves } = await db.prepare(
    `SELECT start_date, end_date FROM leave_requests WHERE employee_code = ? AND status = 'APPROVED'
     AND start_date <= ? AND end_date >= ? ORDER BY start_date DESC`
  ).bind(employee.employee_code, period.endDate, period.startDate).all();
  return response({ period, events:[...results,...archiveEvents].sort((a,b) => b.recorded_at.localeCompare(a.recorded_at)), leaves });
}

const legacyAdjustmentGroup = "CASE WHEN branch_code IN ('HQ','OFFICE') THEN 'office' ELSE 'retail' END";

async function attendanceReportingTables(db) {
  const row = await db.prepare(`SELECT count(*)=6 AS ready FROM sqlite_master WHERE name IN (
    'attendance_adjustments','attendance_adjustments_one_pending_day','attendance_adjustments_reporting',
    'attendance_adjustment_events','effective_attendance_events','effective_legacy_attendance')`).first();
  const ready = row?.ready === 1;
  return {
    ready,
    staging: ready ? 'effective_attendance_events' : 'attendance_events',
    stagingOrder: ready ? 'row_order' : 'rowid',
    legacy: ready ? 'effective_legacy_attendance' : 'legacy_archive_Attendance_Log',
    legacyApproval: ready ? 'a.approved_correction' : '0',
  };
}

async function addOfficeDisplayCodes(db, rows) {
  const codes = [...new Set(rows.map(row => row.employee_code).filter(code => code.startsWith('TEST-APP-')))];
  if (!codes.length || !await db.prepare("SELECT 1 FROM sqlite_schema WHERE name='office_staff_numbers'").first()) return rows;
  const {results} = await db.prepare(`SELECT employee_code, printf('OFF%03d',number) AS staff_code
    FROM office_staff_numbers WHERE employee_code IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(codes)).all();
  const numbers = new Map(results.map(row => [row.employee_code, row.staff_code]));
  return rows.map(row => ({...row, staff_code:numbers.get(row.employee_code) ?? null}));
}

async function attendanceAdjustments(request, env, viewer, subject, operation) {
  const db = env.HR_DB;
  const canReview = canManageTestStaff(env, viewer);
  const owner = canReview && viewer.role === 'OWNER';
  const self = viewer.employee_code.startsWith('TEST-') && viewer.role === 'STAFF';
  if (!canReview && !self) return response({ error: 'review_access_required' }, 403);
  if (!(await attendanceReportingTables(db)).ready) {
    return operation === 'attendance-adjustment-list'
      ? response({ requests: [], targets: [], canReview, available: false })
      : response({ error: 'adjustments_unavailable' }, 503);
  }
  const canUseLegacy = canReview && await canReadLegacyTeam(env, viewer, subject);
  const staffTarget = owner || self ? '' : ` AND (
    (r.source='staging' AND EXISTS (SELECT 1 FROM employees e WHERE e.employee_code=r.employee_code AND e.role='STAFF'))
    ${canUseLegacy ? "OR (r.source='legacy' AND " + legacyOrdinaryEmployee('r.employee_code') + ')' : ''})`;
  const scope = `(${self ? "r.source='staging' AND r.employee_code=?" :
    "(r.requested_by=? OR (? IN ('all',r.payroll_group) AND (r.source='staging' OR ?=1)))" + staffTarget})`;
  const scopeArgs = self ? [viewer.employee_code] : [viewer.employee_code, managementScope(viewer), Number(canUseLegacy)];
  if (operation === 'attendance-adjustment-list') {
    const { results: requests } = await db.prepare(
      `SELECT r.*, COALESCE(l.nickname, a.nickname) AS nickname, COALESCE(l.first_name, a.first_name) AS first_name,
        COALESCE(l.last_name, a.last_name) AS last_name, COALESCE(l.branch_name, b.name, r.branch_id) AS branch_name
       FROM attendance_adjustments r
       LEFT JOIN legacy_roster_preview l ON r.source='legacy' AND l.employee_code=r.employee_code
       LEFT JOIN employee_applications a ON r.source='staging' AND 'TEST-APP-' || a.application_id=r.employee_code
       LEFT JOIN branches b ON r.source='staging' AND b.branch_id=r.branch_id
       WHERE ${scope} ORDER BY r.decision<>'PENDING', r.requested_at DESC LIMIT 100`
    ).bind(...scopeArgs).all();
    const targets = [];
    if (canReview) {
      const { results } = await db.prepare(
        `SELECT 'staging' AS source, e.employee_code, a.nickname, a.first_name, a.last_name, b.name AS branch_name
         FROM employees e JOIN branches b ON b.branch_id=e.home_branch_id
         LEFT JOIN employee_applications a ON 'TEST-APP-' || a.application_id=e.employee_code
         WHERE e.role='STAFF' AND e.active=1 AND e.employee_code GLOB 'TEST-*' AND b.branch_id GLOB 'TEST-*'
           AND ? IN ('all',e.payroll_group) ORDER BY e.rowid`
      ).bind(managementScope(viewer)).all();
      targets.push(...results);
      if (canUseLegacy) {
        const { results: legacy } = await db.prepare(
          `SELECT 'legacy' AS source, employee_code, nickname, first_name, last_name, branch_name
           FROM legacy_roster_preview
           WHERE ? IN ('all', ${legacyAdjustmentGroup}) ${owner ? '' : 'AND ' + legacyOrdinaryEmployee('legacy_roster_preview.employee_code')}
           ORDER BY branch_order, employee_code`
        ).bind(managementScope(viewer)).all();
        targets.push(...legacy);
      }
    }
    const numbered = await addOfficeDisplayCodes(db, requests);
    return response({ requests: numbered.map(row => ({ ...row,
      requested_by: owner || row.requested_by === viewer.employee_code ? row.requested_by : undefined,
      reviewed_by: owner ? row.reviewed_by : undefined, canReview: canReview && row.employee_code !== viewer.employee_code &&
      (row.source !== 'legacy' || canUseLegacy) && (owner || (row.payroll_group === viewer.payroll_group && row.requested_by !== viewer.employee_code)) })),
    targets, canReview, available: true });
  }
  const data = await request.json().catch(() => null);
  if (operation === 'attendance-adjustment-review') {
    if (!canReview) return response({ error: 'review_access_required' }, 403);
    if (typeof data?.id !== 'string' || !['APPROVED', 'REJECTED'].includes(data.decision)) {
      return response({ error: 'invalid_review' }, 400);
    }
    const row = await db.prepare(
      `SELECT r.* FROM attendance_adjustments r WHERE r.adjustment_id=? AND r.decision='PENDING'
       AND r.employee_code<>? AND (?='all' OR (r.payroll_group=? AND r.requested_by<>?))
       AND (r.source='staging' OR ?=1) ${staffTarget}`
    ).bind(data.id, viewer.employee_code, managementScope(viewer), viewer.payroll_group, viewer.employee_code, Number(canUseLegacy)).first();
    if (!row) return response({ error: 'adjustment_conflict' }, 409);
    if (row.source === 'legacy') {
      const ownLegacy = await db.prepare(
        'SELECT 1 AS matches FROM legacy_archive_Employee_Master WHERE employee_code=? AND line_uid=?'
      ).bind(row.employee_code, subject).first();
      if (ownLegacy) return response({ error: 'adjustment_conflict' }, 409);
    }
    const timeSource = row.source === 'legacy'
      ? "SELECT check_type AS action, strftime('%Y-%m-%dT%H:%M:%fZ',datetime,'-7 hours') AS recorded_at FROM effective_legacy_attendance WHERE employee_code=? AND substr(date,1,10)=?"
      : 'SELECT action, recorded_at FROM effective_attendance_events WHERE employee_code=? AND work_date=?';
    const result = await db.prepare(
      `WITH prior AS (${timeSource})
       UPDATE attendance_adjustments SET decision=?, reviewed_by=?, reviewed_at=? WHERE adjustment_id=? AND decision='PENDING'
       AND (?='REJECTED' OR coalesce(check_in_at,(SELECT min(recorded_at) FROM prior WHERE action='CHECK_IN'),'0000')
           < coalesce(check_out_at,(SELECT max(recorded_at) FROM prior WHERE action='CHECK_OUT'),'9999'))`
    ).bind(row.employee_code, row.work_date, data.decision, viewer.employee_code, new Date().toISOString(), data.id, data.decision).run();
    return result.meta.changes ? response({ decision: data.decision }) : response({ error: 'adjustment_conflict', field: 'time_order' }, 409);
  }
  const source = self ? 'staging' : data?.source;
  const code = self ? viewer.employee_code : data?.employeeCode;
  const workDate = data?.workDate;
  const reason = typeof data?.reason === 'string' ? data.reason.trim() : '';
  if (!['staging','legacy'].includes(source) || typeof code !== 'string' || !code || code.length > 100 ||
      !validLeaveDate(workDate) || !reason || reason.length > 500) return response({ error: 'invalid_adjustment' }, 400);
  const first = adjustmentTime(data?.checkIn);
  const last = adjustmentTime(data?.checkOut);
  const now = new Date();
  const nextDay = new Date(Date.parse(workDate + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
  if ((!first && !last) || (data?.checkIn && !first) || (data?.checkOut && !last) ||
      (first && (data.checkIn.slice(0,10) !== workDate || first > now.toISOString())) ||
      (last && (![workDate,nextDay].includes(data.checkOut.slice(0,10)) || last > now.toISOString())) ||
      (first && last && first >= last)) return response({ error: 'invalid_adjustment_time' }, 400);
  if (source === 'legacy' && !canUseLegacy) return response({ error: 'review_access_required' }, 403);
  const target = await db.prepare(source === 'legacy'
    ? `SELECT branch_code AS branch_id, ${legacyAdjustmentGroup} AS payroll_group FROM legacy_roster_preview
       WHERE employee_code=? AND (? IN ('all', ${legacyAdjustmentGroup})) ${owner ? '' : 'AND ' + legacyOrdinaryEmployee('legacy_roster_preview.employee_code')}`
    : `SELECT home_branch_id AS branch_id, payroll_group FROM employees
       WHERE employee_code=? AND role='STAFF' AND active=1 AND employee_code GLOB 'TEST-*'
       AND home_branch_id GLOB 'TEST-*' AND ? IN ('all',payroll_group)`
  ).bind(code, self ? viewer.payroll_group : managementScope(viewer)).first();
  if (!target) return response({ error: 'adjustment_target_unavailable' }, 404);
  const result = await db.prepare(
    `INSERT INTO attendance_adjustments
      (adjustment_id,source,employee_code,branch_id,payroll_group,work_date,check_in_at,check_out_at,reason,requested_by,requested_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`
  ).bind(crypto.randomUUID(), source, code, target.branch_id, target.payroll_group, workDate, first, last,
    reason, viewer.employee_code, now.toISOString()).run();
  return result.meta.changes ? response({ decision: 'PENDING' }, 201) : response({ error: 'adjustment_already_pending' }, 409);
}

function adjustmentTime(value) {
  if (typeof value !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value) ||
    !validLeaveDate(value.slice(0,10))) return null;
  return new Date(value + ':00+07:00').toISOString();
}

async function readLegacyRoster(db, staffOnly = false) {
  const filter = staffOnly ? 'WHERE ' + legacyOrdinaryEmployee('legacy_roster_preview.employee_code') + ' ' : '';
  const { results } = await db.prepare(
    'SELECT employee_code, branch_code AS home_branch_id, branch_name, first_name, last_name, nickname, active ' +
    'FROM legacy_roster_preview ' + filter + 'ORDER BY branch_order, branch_code, active DESC, employee_code'
  ).all();
  return results;
}

async function legacyEmployeeRecord(request, env, viewer, subject) {
  if (viewer.role !== 'OWNER' || !await canPreviewLegacyRoster(env, viewer, subject)) {
    return response({ error: 'review_access_required' }, 403);
  }
  const code = new URL(request.url).searchParams.get('code');
  if (!code || code.length > 100) return response({ error: 'invalid_employee_code' }, 400);
  const db = env.HR_DB;
  const archive = await db.prepare(
    "SELECT 1 AS available FROM sqlite_schema WHERE type = 'table' AND name = 'legacy_archive_import_manifest'"
  ).first();
  if (!archive) return response({ error: 'archive_unavailable' }, 404);
  const employee = await db.prepare(
    `SELECT 1 AS found FROM legacy_archive_Employee_Master m WHERE m.employee_code=?
      AND ${legacyOwnerVisibility('m')}`
  ).bind(code, subject).first();
  if (!employee) return response({ error: 'employee_not_found' }, 404);
  const queries = [
    ['ข้อมูลการจ้าง', `SELECT position AS ตำแหน่ง, employee_type AS ประเภทพนักงาน, start_date AS วันเริ่มงาน,
      employment_status AS สถานะการจ้าง, birth_date AS วันเกิด, national_id AS เลขประจำตัว,
      passport_no AS หนังสือเดินทาง FROM legacy_archive_Employee_Master WHERE employee_code = ?`],
    ['ข้อมูลติดต่อ', `SELECT phone AS โทรศัพท์, current_address AS ที่อยู่ปัจจุบัน, registered_address AS ที่อยู่ทะเบียน,
      emergency_name AS ผู้ติดต่อฉุกเฉิน, emergency_phone AS เบอร์ฉุกเฉิน
      FROM legacy_archive_Employee_Contact WHERE employee_code = ?`],
    ['ทะเบียนเอกสาร', `SELECT doc_type AS ประเภท, doc_status AS สถานะ, file_name AS ชื่อไฟล์, expire_date AS วันหมดอายุ
      FROM legacy_archive_Employee_Documents WHERE employee_code = ? ORDER BY _source_row DESC`],
    ['ข้อมูลเงินเดือน', `SELECT salary_type AS ประเภทค่าจ้าง, base_salary AS ฐานเงินเดือน, daily_wage AS ค่าจ้างรายวัน,
      hourly_ot_rate AS ค่าโอทีต่อชั่วโมง, bank_name AS ธนาคาร, bank_account_no AS เลขบัญชี,
      social_security_status AS สถานะประกันสังคม FROM legacy_archive_Employee_Payroll_Profile WHERE employee_code = ?`],
    ['ยอดจ่ายย้อนหลัง', `SELECT payroll_period AS รอบ, gross_amount AS รายได้รวม, deduct_amount AS ยอดหัก,
      net_amount AS ยอดสุทธิ, status AS สถานะ FROM legacy_archive_Payroll_Summary
      WHERE employee_code = ? ORDER BY payroll_period DESC`],
    ['ยอดวันลา', `SELECT year AS ปี, sick_entitlement AS สิทธิลาป่วย, sick_used AS ใช้ลาป่วย,
      personal_entitlement AS สิทธิลากิจ, personal_used AS ใช้ลากิจ, vacation_entitlement AS สิทธิลาพักร้อน,
      vacation_used AS ใช้ลาพักร้อน FROM legacy_archive_Employee_Leave_Balance WHERE employee_code = ? ORDER BY year DESC`],
  ];
  const sectionsPromise = Promise.all(queries.map(async ([title, query]) => ({
    title, rows: (await db.prepare(query).bind(code).all()).results,
  })));
  return response({ sections: await sectionsPromise });
}

function isLegacyPhotoUrl(url) {
  return typeof url === 'string' && /^https:\/\/drive\.google\.com\/file\/d\/[A-Za-z0-9_-]+\/view(?:\?[^\s#]*)?$/.test(url);
}

async function legacyAttendanceHistory(request, env, viewer, subject) {
  if (viewer.role !== 'OWNER' || !await canPreviewLegacyRoster(env, viewer, subject)) {
    return response({ error: 'review_access_required' }, 403);
  }
  const { searchParams } = new URL(request.url);
  const code = searchParams.get('code');
  const selected = searchParams.get('month');
  if (!code || code.length > 100 || (selected !== null && !/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(selected))) {
    return response({ error: 'invalid_legacy_history' }, 400);
  }
  const db = env.HR_DB;
  const visible = await db.prepare(`SELECT 1 FROM legacy_archive_Employee_Master m
    WHERE m.employee_code=? AND ${legacyOwnerVisibility('m')}`).bind(code, subject).first();
  if (!visible) return response({ error: 'employee_not_found' }, 404);
  const tables = await attendanceReportingTables(db);
  const historyCorrections = tables.ready
    ? `WITH corrections AS MATERIALIZED (
        SELECT work_date, action FROM attendance_adjustment_events WHERE source='legacy' AND employee_code=?
      )`
    : '';
  const originalEvent = tables.ready
    ? `AND NOT EXISTS (SELECT 1 FROM corrections r
        WHERE r.work_date=substr(a.date,1,10) AND r.action=a.check_type)`
    : '';
  const correctedCount = tables.ready
    ? `+ (SELECT count(*) FROM corrections r WHERE r.work_date BETWEEN substr(p.start_date,1,10) AND substr(p.end_date,1,10))`
    : '';
  const { results: periods } = await db.prepare(
    historyCorrections +
    `SELECT p.payroll_period AS month, substr(p.start_date,1,10) AS startDate, substr(p.end_date,1,10) AS endDate,
      (SELECT count(*) FROM legacy_archive_Attendance_Log a WHERE a.employee_code=?
       AND a.date>=substr(p.start_date,1,10) AND a.date<date(substr(p.end_date,1,10), '+1 day')
       ${originalEvent}) ${correctedCount} AS events
     FROM legacy_archive_Payroll_Period p
     WHERE date(substr(p.start_date,1,10)) IS NOT NULL AND date(substr(p.end_date,1,10)) IS NOT NULL
     ORDER BY p.end_date DESC`
  ).bind(...(tables.ready ? [code, code] : [code])).all();
  const period = selected === null ? periods.find(item => item.events > 0) ?? periods[0] :
    periods.find(item => item.month === selected);
  if (!period) return response({ error: 'legacy_period_unavailable' }, 404);
  const { results: rows } = await db.prepare(
    `SELECT a.datetime AS recordedAt, substr(a.date,1,10) AS workDate, a.check_type AS action,
      COALESCE(b.branch_name, a.branch_id) AS branch, a.photo_url AS url, ${tables.legacyApproval} AS approved_correction
     FROM ${tables.legacy} a LEFT JOIN legacy_archive_Branches b ON b.branch_id = a.branch_id
     WHERE a.employee_code = ? AND a.date >= ? AND a.date < date(?, '+1 day')
     ORDER BY a.datetime DESC, a._source_row DESC`
  ).bind(code, period.startDate, period.endDate).all();
  return response({ periods, period, events: rows.map(row => ({ ...row, url: isLegacyPhotoUrl(row.url) ? row.url : null })) });
}

async function staffAttendancePhoto(request, env, viewer) {
  if (viewer.role !== 'OWNER' || !canManageTestStaff(env, viewer)) {
    return response({ error: 'review_access_required' }, 403);
  }
  const code = new URL(request.url).searchParams.get('code');
  if (!code?.startsWith('TEST-') || code.length > 100) return response({ error: 'invalid_employee_code' }, 400);
  const photo = await env.HR_DB.prepare(
    `SELECT a.recorded_at AS recordedAt, a.action, b.name AS branch, a.selfie_jpeg_base64 AS jpeg
     FROM attendance_events a JOIN branches b ON b.branch_id = a.branch_id
     WHERE a.employee_code = ? AND a.branch_id GLOB 'TEST-*' AND a.selfie_jpeg_base64 IS NOT NULL
     ORDER BY a.recorded_at DESC, a.rowid DESC LIMIT 1`
  ).bind(code).first();
  return response({ latestPhoto: photo ?? null });
}

const staffResignationReasons = ['ลาออกด้วยเหตุผลส่วนตัว', 'ได้งานใหม่', 'ย้ายที่อยู่', 'ศึกษาต่อ',
  'สุขภาพ', 'สิ้นสุดสัญญา', 'อื่น ๆ'];

async function applyDueStaffTransfers(db) {
  if (!await staffChangesAvailable(db)) return false;
  await db.prepare(`WITH due AS (
    SELECT account_code,branch_id,row_number() OVER(PARTITION BY account_code ORDER BY start_date DESC,rowid DESC) AS priority
    FROM staff_changes WHERE kind='permanent' AND account_code IS NOT NULL AND start_date<=?
  ) UPDATE employees AS e SET home_branch_id=due.branch_id,
    payroll_group=CASE WHEN due.branch_id='TEST-OFFICE' THEN 'office' ELSE 'retail' END
  FROM due WHERE due.priority=1 AND e.employee_code=due.account_code AND e.role='STAFF'
    AND e.active=1 AND (e.home_branch_id<>due.branch_id OR e.payroll_group<>CASE WHEN due.branch_id='TEST-OFFICE' THEN 'office' ELSE 'retail' END)`)
    .bind(bangkokWorkDate(new Date())).run();
  return true;
}

async function staffChangesAvailable(db) {
  return (await db.prepare("SELECT 1 AS available FROM sqlite_schema WHERE type='table' AND name='staff_changes'").first())?.available === 1;
}

async function hasArchivedEmployeeMaster(db) {
  return !!await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='legacy_archive_Employee_Master'").first();
}

async function hasResignedLegacyIdentity(db, subject) {
  return await staffChangesAvailable(db) && await hasArchivedEmployeeMaster(db) &&
    !!await db.prepare(`SELECT 1 FROM staff_changes c JOIN legacy_archive_Employee_Master a
      ON a.employee_code=c.employee_code WHERE c.source='legacy' AND c.kind='resignation' AND a.line_uid=? LIMIT 1`)
      .bind(subject).first();
}

function staffBranchKey(id) {
  const key = id.replace(/^TEST-/, '');
  return key === 'HQ' ? 'OFFICE' : key;
}

function applyStaffChanges(people, changes, today, source) {
  return people.map(person => {
    const history = changes.filter(change => source === 'legacy'
      ? (change.source === source && change.employee_code === person.employee_code) ||
        (person.account_code && change.account_code === person.account_code)
      : change.account_code === person.employee_code);
    const resignation = history.find(change => change.kind === 'resignation');
    const permanent = history.filter(change => change.kind === 'permanent' && change.start_date <= today)
      .sort((a,b) => b.start_date.localeCompare(a.start_date))[0];
    const scheduledPermanent = history.filter(change => change.kind === 'permanent' && change.start_date > today)
      .sort((a,b) => a.start_date.localeCompare(b.start_date))[0];
    const temporary = history.find((change, index) => change.kind === 'temporary' && change.end_date >= today &&
      (!permanent || index < history.indexOf(permanent)));
    const effective = temporary?.start_date <= today ? temporary : permanent;
    const { account_code, ...details } = person;
    return {
      ...details,
      home_branch_id: effective ? (source === 'legacy' ? staffBranchKey(effective.branch_id) : effective.branch_id) : person.home_branch_id,
      branch_name: effective?.branch_name ?? person.branch_name,
      active: resignation ? 0 : person.active,
      resignation, temporary, permanent, scheduledPermanent, history,
    };
  });
}

async function changeStaffEmployment(request, env, reviewer, subject) {
  if (env.HR_ENVIRONMENT !== 'staging' || reviewer.role !== 'OWNER') {
    return response({ error: 'review_access_required' }, 403);
  }
  const body = await request.json().catch(() => null);
  const { employeeCode, source, kind, branchId, startDate, endDate, reason } = body ?? {};
  const note = typeof body?.note === 'string' ? body.note.trim() : '';
  const isDate = date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
  const now = new Date();
  const today = bangkokWorkDate(now);
  if (!['staging', 'legacy'].includes(source) || typeof employeeCode !== 'string' || !employeeCode ||
      employeeCode.length > 100 || !['temporary', 'permanent', 'resignation'].includes(kind) ||
      !isDate(startDate) || note.length > 500 ||
      (kind === 'temporary' && (!isDate(endDate) || startDate < today || endDate < startDate)) ||
      (kind === 'resignation' && (startDate > today || !staffResignationReasons.includes(reason) || (reason === 'อื่น ๆ' && !note)))) {
    return response({ error: 'invalid_staff_change' }, 400);
  }
  if (source === 'legacy' && !await canPreviewLegacyRoster(env, reviewer, subject)) {
    return response({ error: 'review_access_required' }, 403);
  }
  const db = env.HR_DB;
  if (!await staffChangesAvailable(db)) return response({ error: 'staff_changes_unavailable' }, 503);
  const archived = source === 'legacy' && await hasArchivedEmployeeMaster(db);
  const target = archived
    ? await db.prepare(`SELECT p.active, p.branch_code AS home_branch_id, e.employee_code AS account_code, e.role, e.active AS account_active
       FROM legacy_roster_preview p LEFT JOIN legacy_archive_Employee_Master a ON a.employee_code=p.employee_code
       LEFT JOIN employees e ON e.line_user_id=a.line_uid WHERE p.employee_code=?`).bind(employeeCode).first()
    : source === 'legacy'
      ? await db.prepare('SELECT active,branch_code AS home_branch_id FROM legacy_roster_preview WHERE employee_code=?').bind(employeeCode).first()
      : await db.prepare(`SELECT active, home_branch_id, employee_code AS account_code, role, active AS account_active FROM employees
       WHERE employee_code=? AND employee_code GLOB 'TEST-*' AND home_branch_id GLOB 'TEST-*'`).bind(employeeCode).first();
  if (!target || (target.account_code && (target.role !== 'STAFF' || !target.account_code.startsWith('TEST-')))) {
    return response({ error: 'employee_not_found' }, 404);
  }
  if (kind !== 'resignation' && staffBranchKey(target.home_branch_id) === 'OFFICE') {
    return response({ error: 'office_transfer_not_available' }, 400);
  }
  if (kind !== 'resignation' && !(target.account_code ? target.account_active : target.active)) {
    return response({ error: 'staff_change_conflict' }, 409);
  }
  const branch = kind === 'resignation' ? null : await db.prepare(`SELECT b.branch_id,
      CASE WHEN b.branch_id='TEST-OFFICE' THEN 'office' ELSE 'retail' END AS payroll_group
      FROM branches b JOIN registration_options o ON o.branch_id=b.branch_id AND o.active=1
      WHERE b.branch_id=? AND b.branch_id GLOB 'TEST-*' LIMIT 1`).bind(typeof branchId === 'string' ? branchId : '').first();
  if (kind !== 'resignation' && !branch) return response({ error: 'invalid_staff_change' }, 400);
  const id = crypto.randomUUID();
  const account = target.account_code ?? null;
  const commands = [db.prepare(`INSERT INTO staff_changes
      (change_id, source, employee_code, account_code, kind, branch_id, start_date, end_date, reason, note, changed_by, changed_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM staff_changes c
        WHERE ((c.source=? AND c.employee_code=?) OR c.account_code=?) AND
          (c.kind='resignation' OR (?='temporary' AND c.kind='temporary' AND c.start_date<=? AND c.end_date>=?
            AND NOT EXISTS (SELECT 1 FROM staff_changes p WHERE p.kind='permanent' AND p.start_date<=c.start_date AND p.rowid>c.rowid
              AND ((p.source=c.source AND p.employee_code=c.employee_code) OR p.account_code=c.account_code)))))
      AND (? <> 'resignation' OR COALESCE((SELECT action FROM attendance_events a WHERE a.employee_code=?
                          ORDER BY recorded_at DESC, rowid DESC LIMIT 1),'') <> 'CHECK_IN')`)
    .bind(id, source, employeeCode, account, kind, branch?.branch_id ?? null, startDate,
      kind === 'temporary' ? endDate : null, kind === 'resignation' ? reason : null, note || null,
      reviewer.employee_code, now.toISOString(), source, employeeCode, account, kind, endDate ?? null, startDate, kind, account)];
  if (account && kind === 'resignation') {
    commands.push(db.prepare(`UPDATE employees SET active=0 WHERE employee_code=?
      AND EXISTS (SELECT 1 FROM staff_changes WHERE change_id=?)`).bind(account, id));
  }
  const [result] = await db.batch(commands);
  if (result.meta.changes && account && kind === 'permanent' && startDate <= today) await applyDueStaffTransfers(db);
  return result.meta.changes ? response({ saved: true }, 201) : response({ error: 'staff_change_conflict' }, 409);
}

async function staffDirectory(env, reviewer, subject, staffOnly = false) {
  if (!canManageTestStaff(env, reviewer)) return response({ error: 'review_access_required' }, 403);
  const { results } = await env.HR_DB.prepare(
    'SELECT e.employee_code, e.payroll_group, e.role, e.active, e.home_branch_id, b.name AS branch_name, ' +
    'a.first_name, a.last_name, a.nickname, e.leave_owner_only FROM employees e JOIN branches b ON b.branch_id = e.home_branch_id ' +
    "LEFT JOIN employee_applications a ON e.employee_code = 'TEST-APP-' || a.application_id " +
    "WHERE e.employee_code GLOB 'TEST-*' AND e.home_branch_id GLOB 'TEST-*' " +
    "AND (?='all' OR (e.payroll_group=? AND e.role='STAFF')) " +
    'ORDER BY (SELECT COALESCE(MIN(o.display_order), 2147483647) FROM registration_options o WHERE o.branch_id = b.branch_id), ' +
    'b.branch_id, e.active DESC, a.first_name, e.employee_code'
  ).bind(managementScope(reviewer), reviewer.payroll_group).all();
  const { results: branches } = await env.HR_DB.prepare(
    'SELECT branch_id, MIN(label) AS name FROM registration_options WHERE active = 1 ' +
    "AND branch_id GLOB 'TEST-*' AND ? IN ('all', CASE WHEN branch_id='TEST-OFFICE' THEN 'office' ELSE 'retail' END) " +
    'GROUP BY branch_id ORDER BY MIN(display_order), branch_id'
  ).bind(managementScope(reviewer)).all();
  const legacyEmployees = await canReadLegacyTeam(env, reviewer, subject)
    ? (await readLegacyRoster(env.HR_DB, staffOnly || reviewer.role !== "OWNER")).filter(person => reviewer.role === 'OWNER' ||
      (staffBranchKey(person.home_branch_id) === 'OFFICE' ? 'office' : 'retail') === reviewer.payroll_group) : [];
  const available = await staffChangesAvailable(env.HR_DB);
  const today = bangkokWorkDate(new Date());
  const changes = available ? (await env.HR_DB.prepare(`SELECT c.*, b.name AS branch_name FROM staff_changes c
    LEFT JOIN branches b ON b.branch_id=c.branch_id ORDER BY c.rowid DESC`).all()).results : [];
  const numbered = !!await env.HR_DB.prepare("SELECT 1 FROM sqlite_schema WHERE name='office_staff_numbers'").first();
  const numbers = numbered ? new Map((await env.HR_DB.prepare(`SELECT n.employee_code, printf('OFF%03d',n.number) AS staff_code
    FROM office_staff_numbers n JOIN employees e ON e.employee_code=n.employee_code
    WHERE ?='all' OR (e.role='STAFF' AND e.payroll_group=?)`).bind(managementScope(reviewer),reviewer.payroll_group).all()).results
    .map(row => [row.employee_code,row.staff_code])) : new Map();
  const accounts = applyStaffChanges(results, changes, today, 'staging')
    .filter(person => !/^TEST-(?:LEGACY-|OFFICE-)/i.test(person.employee_code))
    .map(person => ({...person, staff_code:numbers.get(person.employee_code) ?? null,
      branch_name:person.home_branch_id === 'TEST-OFFICE' ? 'ออฟฟิศ' : person.branch_name}));
  const officeOrder = new Map([
    ['OFF001',1], ['OFF003',2], ['OFF007',4], ['OFF005',5], ['OFF004',6],
    ['OFF008',7], ['OFF002',8], ['OFF006',10],
  ]);
  const reserved = new Map([['ปอง',3],['แหวน',9]]);
  const officeNumber = person => Number(person.staff_code?.slice(3)) || Number.MAX_SAFE_INTEGER;
  const officePosition = person => officeOrder.get(person.staff_code) ??
    reserved.get(person.nickname?.trim()) ?? 11;
  const officeAccounts = accounts.filter(person => person.home_branch_id === 'TEST-OFFICE')
    .sort((a,b) => officePosition(a)-officePosition(b) || officeNumber(a)-officeNumber(b));
  const otherAccounts = accounts.filter(person => person.home_branch_id !== 'TEST-OFFICE');
  const linked = legacyEmployees.length && changes.length && await hasArchivedEmployeeMaster(env.HR_DB)
    ? (await env.HR_DB.prepare(`SELECT a.employee_code, e.employee_code AS account_code FROM legacy_archive_Employee_Master a
        JOIN employees e ON e.line_user_id=a.line_uid WHERE e.role='STAFF' AND e.employee_code GLOB 'TEST-*'`).all()).results : [];
  const accountCodes = new Map(linked.map(row => [row.employee_code, row.account_code]));
  const roster = applyStaffChanges(legacyEmployees.map(person => ({ ...person,
    account_code: accountCodes.get(person.employee_code) })), changes, today, 'legacy');
  // Restrict management history to owners, including reasons and notes.
  const limited = rows => reviewer.role === 'OWNER' ? rows : rows.map(
    ({ history, resignation, temporary, permanent, scheduledPermanent, leave_owner_only, ...person }) => person);
  return response({ employees: limited([...officeAccounts,...otherAccounts]), legacyEmployees: limited(roster), branches, today, staffResignationReasons,
    canChangeAccess: reviewer.role === 'OWNER', canManageEmployment: available && reviewer.role === 'OWNER' });
}

function staffContactSummary(profile) {
  const {first_name,last_name,nickname,branch_name,mobile,contact_address,current_address,document_present} = profile;
  return {first_name,last_name,nickname,branch_name,mobile,contact_address:contact_address || current_address || null,
    document_present:Number(Boolean(document_present))};
}

async function staffDetail(request, env, viewer, operation, subject) {
  const owner = viewer.role === 'OWNER';
  if (!canManageTestStaff(env, viewer) || (operation === 'staff-document' && !owner)) {
    return response({ error:'review_access_required' },403);
  }
  const {searchParams} = new URL(request.url);
  const code = searchParams.get('code');
  if (!code || code.length > 100) return response({error:'invalid_employee_code'},400);
  const db = env.HR_DB;
  if (searchParams.get('source') === 'legacy' && operation === 'staff-detail') {
    if (!await canReadLegacyTeam(env,viewer,subject)) return response({error:'review_access_required'},403);
    const row = await db.prepare(`SELECT m.first_name,m.last_name,m.nickname,m.birth_date,
      CASE WHEN p.branch_code IN ('HQ','OFFICE') THEN 'ออฟฟิศ' ELSE p.branch_name END AS branch_name,
      (SELECT phone FROM legacy_archive_Employee_Contact c WHERE c.employee_code=m.employee_code ORDER BY _source_row DESC LIMIT 1) AS mobile,
      (SELECT current_address FROM legacy_archive_Employee_Contact c WHERE c.employee_code=m.employee_code ORDER BY _source_row DESC LIMIT 1) AS current_address,
      (SELECT registered_address FROM legacy_archive_Employee_Contact c WHERE c.employee_code=m.employee_code ORDER BY _source_row DESC LIMIT 1) AS registered_address,
      (SELECT bank_name FROM legacy_archive_Employee_Payroll_Profile f WHERE f.employee_code=m.employee_code ORDER BY _source_row DESC LIMIT 1) AS bank_name,
      (SELECT bank_account_no FROM legacy_archive_Employee_Payroll_Profile f WHERE f.employee_code=m.employee_code ORDER BY _source_row DESC LIMIT 1) AS bank_account_no,
      EXISTS(SELECT 1 FROM legacy_archive_Employee_Documents d WHERE d.employee_code=m.employee_code
        AND (nullif(trim(d.file_name),'') IS NOT NULL OR upper(trim(d.doc_status)) IN ('UPLOADED','VERIFIED'))) AS document_present
      FROM legacy_archive_Employee_Master m JOIN legacy_roster_preview p ON p.employee_code=m.employee_code
      WHERE m.employee_code=? AND ${legacyOwnerVisibility('m')} AND (?=1 OR (${branchPayroll('p.branch_code')}=? AND ${legacyStaffOnly('m')}))`)
      .bind(code,subject,Number(owner),viewer.payroll_group).first();
    return row ? response({profile:owner ? row : staffContactSummary(row),canOpenDocument:false}) : response({error:'employee_not_found'},404);
  }
  if (!code.startsWith('TEST-')) return response({error:'invalid_employee_code'},400);
  const profile = await db.prepare(`SELECT e.line_user_id, CASE WHEN e.home_branch_id='TEST-OFFICE' THEN 'ออฟฟิศ' ELSE b.name END AS branch_name,
    a.first_name,a.last_name,a.nickname,a.gender,a.birth_date,a.mobile,a.contact_address,a.nationality,a.document_type,
    length(a.document_bytes)>0 AS document_present
    FROM employees e JOIN branches b ON b.branch_id=e.home_branch_id
    LEFT JOIN employee_applications a ON a.line_user_id=e.line_user_id AND a.status='APPROVED'
    WHERE e.employee_code=? AND e.home_branch_id GLOB 'TEST-*'
      AND e.role<>'OWNER' AND (?=1 OR (e.role='STAFF' AND e.payroll_group=?))`)
    .bind(code,Number(owner),viewer.payroll_group).first();
  if (!profile) return response({error:'employee_not_found'},404);
  if (operation === 'staff-document') {
    const file = await db.prepare(`SELECT document_mime,document_bytes FROM employee_applications
      WHERE line_user_id=? AND status='APPROVED'`).bind(profile.line_user_id).first();
    if (!file?.document_bytes || !['image/jpeg','image/png','application/pdf'].includes(file.document_mime)) {
      return response({error:'document_not_found'},404);
    }
    return new Response(new Uint8Array(file.document_bytes), {headers:{
      'Content-Type':file.document_mime, 'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff',
    }});
  }
  const {line_user_id, ...application} = profile;
  const {profile:baseline} = await profileBaseline(db,line_user_id);
  const hasChanges = !!await db.prepare("SELECT 1 FROM sqlite_schema WHERE name='profile_changes'").first();
  const full = hasChanges ? await db.prepare(`SELECT profile_json FROM profile_changes WHERE employee_code=? AND status='APPROVED'
    AND json_extract(profile_json,'$.registration_only') IS NULL ORDER BY rowid DESC LIMIT 1`).bind(code).first() : null;
  const approved = hasChanges ? await approvedRegistrationProfile(db,code) : null;
  const merged = {...baseline,...Object.fromEntries(Object.entries(application).filter(([,value]) => value != null)),
    ...(full ? JSON.parse(full.profile_json) : {}),...approved};
  if (!owner) return response({profile:staffContactSummary(merged),canOpenDocument:false});
  const fields = ['first_name','last_name','nickname','branch_name','gender','birth_date','mobile','contact_address',
    'current_address','registered_address','nationality','bank_name','bank_account_no','document_present'];
  fields.push('document_type','identity_type','identity_number');
  return response({profile:Object.fromEntries(fields.map(key => [key,merged[key] ?? null])),canOpenDocument:!!profile.document_present});
}

function financeGroup(person) {
  const branch = staffBranchKey(person.home_branch_id);
  return branch === 'OFFICE' ? 'office' : branch.startsWith('P ') ? 'pikmee' : branch.startsWith('C ') ? 'cado' : '';
}

async function staffFinances(request, env, viewer, subject, operation) {
  if (!canManageTestStaff(env, viewer) || env.HR_ENVIRONMENT !== 'staging') {
    return response({ error:'review_access_required' }, 403);
  }
  const saving = operation === 'save-staff-finances';
  const data = saving ? await request.json().catch(() => null) : Object.fromEntries(new URL(request.url).searchParams);
  const today = bangkokWorkDate(new Date());
  const { date = today, type, category, batchId, entries } = data ?? {};
  if (!validLeaveDate(date) || (saving && (!['expense','advance'].includes(type) ||
    !Array.isArray(entries) || !entries.length || entries.length > (type === 'expense' ? 1 : 350) ||
    typeof batchId !== 'string' || !/^[0-9a-f-]{36}$/.test(batchId)))) {
    return response({ error:'invalid_finance_entry' }, 400);
  }
  const db = env.HR_DB;
  const available = !!await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='staff_finances'").first();
  if (saving && !available) return response({ error:'finance_unavailable' }, 503);
  const plansAvailable = available && !!await db.prepare("SELECT 1 FROM pragma_table_info('staff_finances') WHERE name='first_deduction_month'").first();
  const directory = await (await staffDirectory(env, viewer, subject)).json();
  const people = [...directory.legacyEmployees.filter(person => person.active).map(person => ({...person, source:'legacy'})),
    ...directory.employees.filter(person => person.active && person.role === 'STAFF').map(person => ({...person, source:'staging'}))]
    .map(person => ({ source:person.source, employee_code:person.employee_code, branch_id:staffBranchKey(person.home_branch_id),
      branch_name:person.branch_name, group:financeGroup(person),
      payroll_group:person.payroll_group ?? (financeGroup(person) === 'office' ? 'office' : 'retail'),
      name:[person.nickname, [person.first_name, person.last_name].filter(Boolean).join(' ')].filter(Boolean).join(' · ') }))
    .filter(person => person.group);
  const legacyAllowed = await canReadLegacyTeam(env, viewer, subject);
  const owner = viewer.role === 'OWNER';
  const periods = owner || viewer.payroll_group === 'retail' ? [payrollWindow('retail', date)] : [];
  if (!saving) {
    const totals = [];
    for (const period of periods) {
      const sums = available ? (await db.prepare(`SELECT source, count(DISTINCT employee_code) AS people,
          sum(amount_satang) AS amount_satang FROM staff_finances WHERE entry_type='advance'
          AND payroll_group=? AND work_date BETWEEN ? AND ? AND (source='staging' OR ?=1)
          GROUP BY source`).bind(period.group, period.startDate, period.endDate, Number(legacyAllowed)).all()).results : [];
      totals.push({...period, sums});
    }
    const balances = available && type !== 'advance' ? (await db.prepare(
      "SELECT source, employee_code, sum(amount_satang) AS amount_satang FROM staff_finances WHERE entry_type='expense'" +
      " AND ? IN ('all',payroll_group) AND (source='staging' OR ?=1)" +
      " AND work_date<=? AND work_date>=date(?,'-1 year') AND date(work_date,'+1 year')>?" +
      " GROUP BY source, employee_code"
    ).bind(managementScope(viewer), Number(legacyAllowed), today, today, today).all()).results : [];
    const visible = new Set(people.map(person => person.source + ':' + person.employee_code));
    const due = [];
    if (plansAvailable && type === 'advance' && periods.length) {
      const closingMonth = periods[0].endDate.slice(0,7);
      const monthIndex = value => Number(value.slice(0,4)) * 12 + Number(value.slice(5,7));
      const plans = await db.prepare(`SELECT source,employee_code,amount_satang,installment_satang,first_deduction_month
        FROM staff_finances WHERE entry_type='advance' AND payroll_group='retail'
         AND first_deduction_month<=? AND (source='staging' OR ?=1)`).bind(closingMonth,Number(legacyAllowed)).all();
      for (const plan of plans.results) {
        if (!visible.has(plan.source + ':' + plan.employee_code)) continue;
        const remainder = plan.amount_satang - (monthIndex(closingMonth) - monthIndex(plan.first_deduction_month)) * plan.installment_satang;
        if (remainder > 0) due.push({...plan, due_satang:Math.min(remainder, plan.installment_satang)});
      }
    }
    return response({ available, plansAvailable, today, people, totals, due,
      balances: balances.filter(row => visible.has(row.source + ':' + row.employee_code)) });
  }
  const note = typeof data.note === 'string' ? data.note.trim() : '';
  if (note.length > 500 || (type === 'expense' &&
    (!['medical','uniform','other'].includes(category) || (category === 'other' && !note)))) {
    return response({ error:'invalid_finance_entry' }, 400);
  }
  const targets = new Map(people.map(person => [person.source + ':' + person.employee_code, person]));
  const seen = new Set();
  const rows = [];
  for (const entry of entries) {
    const { source, employeeCode, amount, installment, firstMonth } = entry ?? {};
    const key = source + ':' + employeeCode;
    const person = targets.get(key);
    const amountParts = typeof amount === 'string' && /^(0|[1-9]\d{0,7})(?:\.(\d{1,2}))?$/.exec(amount);
    const satang = amountParts && Number(amountParts[1]) * 100 + Number((amountParts[2] ?? '').padEnd(2, '0'));
    if (!person || (type === 'advance' && (person.payroll_group !== 'retail' || date.slice(8) !== '16')) ||
      seen.has(key) || !satang || satang > 1000000000) return response({ error:'invalid_finance_entry' }, 400);
    let installmentSatang = null;
    const hasPlan = installment != null || firstMonth != null;
    if (hasPlan) {
      if (!plansAvailable) return response({error:'advance_plan_unavailable'},503);
      const parts = typeof installment === 'string' && /^(0|[1-9]\d{0,7})(?:\.(\d{1,2}))?$/.exec(installment);
      installmentSatang = parts && Number(parts[1]) * 100 + Number((parts[2] ?? '').padEnd(2,'0'));
      if (type !== 'advance' || !installmentSatang || installmentSatang > satang ||
        typeof firstMonth !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(firstMonth) ||
        firstMonth < payrollWindow('retail',date).endDate.slice(0,7)) return response({error:'invalid_advance_plan'},400);
    }
    seen.add(key);
    rows.push({ id:crypto.randomUUID(), source, employeeCode, group:person.payroll_group, branch:person.branch_id, satang,
      installmentSatang, firstMonth:hasPlan ? firstMonth : null });
  }
  try {
    await db.prepare(`INSERT INTO staff_finances
      (entry_id,source,employee_code,payroll_group,branch_id,entry_type,category,note,work_date,
       amount_satang,batch_id,recorded_by,recorded_at${plansAvailable ? ',installment_satang,first_deduction_month' : ''})
      SELECT json_extract(value,'$.id'),json_extract(value,'$.source'),json_extract(value,'$.employeeCode'),
        json_extract(value,'$.group'),json_extract(value,'$.branch'),?,?,?,?,json_extract(value,'$.satang'),?,?,?
        ${plansAvailable ? ",json_extract(value,'$.installmentSatang'),json_extract(value,'$.firstMonth')" : ''}
      FROM json_each(?) WHERE true ON CONFLICT(batch_id,source,employee_code) DO NOTHING`)
      .bind(type, type === 'advance' ? 'advance' : category, note || null, date, batchId,
        viewer.employee_code, new Date().toISOString(), JSON.stringify(rows)).run();
  } catch (error) {
    if (String(error?.message).includes('staff_finances.advance_date')) {
      return response({ error:'advance_already_recorded' }, 409);
    }
    throw error;
  }
  return response({ saved: entries.length }, 201);
}

async function setLeaveApprover(request, env, reviewer) {
  if (env.HR_ENVIRONMENT !== 'staging' || reviewer.role !== 'OWNER' || !canManageTestStaff(env, reviewer)) {
    return response({error:'review_access_required'},403);
  }
  const { employeeCode, ownerOnly } = await request.json().catch(() => null) ?? {};
  if (typeof employeeCode !== 'string' || !employeeCode.startsWith('TEST-') || employeeCode.length > 100 ||
      typeof ownerOnly !== 'boolean') return response({error:'invalid_leave_approver'},400);
  const result = await env.HR_DB.prepare(`UPDATE employees SET leave_owner_only=?
    WHERE employee_code=? AND active=1 AND role='STAFF' AND payroll_group='office' AND home_branch_id='TEST-OFFICE'`)
    .bind(Number(ownerOnly),employeeCode).run();
  return result.meta.changes ? response({ownerOnly}) : response({error:'leave_approver_conflict'},409);
}

async function promoteOfficeManager(request, env, reviewer) {
  if (env.HR_ENVIRONMENT !== 'staging' || reviewer.role !== 'OWNER' || !canManageTestStaff(env, reviewer)) {
    return response({ error:'review_access_required' },403);
  }
  const body = await request.json().catch(() => null);
  const code = body?.employeeCode;
  if (typeof code !== 'string' || !code.startsWith('TEST-') || code.length > 100) {
    return response({ error:'invalid_employee_code' },400);
  }
  const result = await env.HR_DB.prepare(`UPDATE employees SET role='MANAGER'
    WHERE employee_code=? AND role='STAFF' AND active=1 AND payroll_group='office'
      AND home_branch_id='TEST-OFFICE'`).bind(code).run();
  return result.meta.changes ? response({ role:'MANAGER' }) : response({ error:'role_change_conflict' },409);
}

async function changeStaffAccess(request, env, reviewer) {
  if (env.HR_ENVIRONMENT !== 'staging' || reviewer.role !== 'OWNER') {
    return response({ error: 'review_access_required' }, 403);
  }
  const { employeeCode, active } = await request.json().catch(() => null) ?? {};
  if (typeof employeeCode !== 'string' || typeof active !== 'boolean') {
    return response({ error: 'invalid_staff_access' }, 400);
  }
  const db = env.HR_DB;
  const resignationGuard = active && await staffChangesAvailable(db)
    ? "AND NOT EXISTS (SELECT 1 FROM staff_changes WHERE account_code=employees.employee_code AND kind='resignation')" : '';
  const changeId = crypto.randomUUID();
  const [record] = await db.batch([
    db.prepare(`INSERT INTO staff_access_history (change_id, employee_code, changed_by, active, changed_at)
      SELECT ?, employee_code, ?, ?, ? FROM employees
      WHERE employee_code = ? AND employee_code GLOB 'TEST-*' AND home_branch_id GLOB 'TEST-*'
        AND role = 'STAFF' AND active <> ? ${resignationGuard}
        AND (? = 1 OR COALESCE((SELECT action FROM attendance_events e WHERE e.employee_code = employees.employee_code
                              ORDER BY recorded_at DESC, rowid DESC LIMIT 1), '') <> 'CHECK_IN')`)
      .bind(changeId, reviewer.employee_code, Number(active), new Date().toISOString(), employeeCode, Number(active), Number(active)),
    db.prepare(`UPDATE employees SET active = ?
      WHERE employee_code = ? AND EXISTS (SELECT 1 FROM staff_access_history WHERE change_id = ?)`)
      .bind(Number(active), employeeCode, changeId),
  ]);
  return record.meta.changes ? response({ active }) : response({ error: 'staff_access_conflict' }, 409);
}

const teamAttendanceScope = "e.employee_code GLOB 'TEST-*' AND t.branch_id GLOB 'TEST-*' " +
  `AND (?='all' OR (e.payroll_group=? AND ${branchPayroll('t.branch_id')}=?
    AND e.role='STAFF'))`;

const teamAttendanceRows = tables => `WITH RECURSIVE
  dates(work_date) AS (
    SELECT ? UNION ALL SELECT date(work_date, '+1 day')
    FROM dates WHERE date(work_date, '+1 day') <= ?
  ),
  report_rows AS (
    SELECT employee_code, branch_id, work_date, action, recorded_at, event_id, ${tables.stagingOrder} AS row_order
    FROM ${tables.staging} WHERE work_date BETWEEN ? AND ?
    UNION ALL
    SELECT r.employee_code, e.home_branch_id, d.work_date, 'LEAVE', NULL, NULL, 0
    FROM dates d JOIN leave_requests r ON d.work_date BETWEEN r.start_date AND r.end_date
    JOIN employees e ON e.employee_code = r.employee_code WHERE r.status = 'APPROVED'
  ) `;

async function legacyPayrollPeriods(db, adjustmentsReady) {
  // An approved adjustment supplies a replacement on the same work date, or adds a missing event.
  const correctedPeriod = adjustmentsReady
    ? `OR EXISTS (SELECT 1 FROM attendance_adjustments r WHERE r.source='legacy' AND r.decision='APPROVED'
        AND r.work_date BETWEEN substr(p.start_date,1,10) AND substr(p.end_date,1,10))`
    : '';
  const { results } = await db.prepare(
    `SELECT p.payroll_period AS month, substr(p.start_date,1,10) AS startDate, substr(p.end_date,1,10) AS endDate,
       (EXISTS (SELECT 1 FROM legacy_archive_Attendance_Log a
         WHERE a.date>=substr(p.start_date,1,10) AND a.date<date(substr(p.end_date,1,10), '+1 day'))
        ${correctedPeriod}) AS hasEvents
     FROM legacy_archive_Payroll_Period p ORDER BY p.end_date DESC`
  ).all();
  return results;
}

async function legacyTeamCalendar(db, selected) {
  const tables = await attendanceReportingTables(db);
  const periods = await legacyPayrollPeriods(db, tables.ready);
  const period = selected === null ? periods.find(item => item.hasEvents) ?? periods[0] :
    periods.find(item => item.month === selected);
  if (!period) return response({ error: 'legacy_period_unavailable' }, 404);
  const { results: days } = await db.prepare(
    `SELECT substr(a.date,1,10) AS work_date, a.branch_id, COALESCE(b.branch_name,a.branch_id) AS branch_name,
      count(*) AS events
     FROM ${tables.legacy} a LEFT JOIN legacy_archive_Branches b ON b.branch_id=a.branch_id
     WHERE a.date >= ? AND a.date < date(?, '+1 day')
     GROUP BY substr(a.date,1,10), a.branch_id, b.branch_name, b._source_row
     ORDER BY COALESCE(b._source_row,2147483647), a.branch_id, work_date`
  ).bind(period.startDate, period.endDate).all();
  return response({ month: period.month, period, periods, days });
}

async function teamAttendanceCalendar(request, env, reviewer, subject) {
  if (!canManageTestStaff(env, reviewer)) return response({ error: 'review_access_required' }, 403);
  const { searchParams } = new URL(request.url);
  const group = searchParams.get('group') ?? '';
  const selected = searchParams.get('month');
  const today = bangkokWorkDate(new Date());
  if (selected !== null && !/^\d{4}-(0[1-9]|1[0-2])$/.test(selected)) return response({ error: 'invalid_work_month' }, 400);
  if (searchParams.get('source') === 'legacy') {
    if (reviewer.role !== 'OWNER' || !await canPreviewLegacyRoster(env, reviewer, subject)) {
      return response({ error: 'review_access_required' }, 403);
    }
    return legacyTeamCalendar(env.HR_DB, selected);
  }
  if (group && !['office', 'retail'].includes(group)) return response({ error: 'invalid_payroll_group' }, 400);
  if (group && reviewer.role !== 'OWNER' && group !== reviewer.payroll_group) return response({ error: 'review_access_required' }, 403);
  const period = group ? payrollWindow(group, selected === null ? today : selected + '-01') : null;
  const month = period ? period.endDate.slice(0, 7) : selected ?? today.slice(0, 7);
  const start = period?.startDate ?? month + '-01';
  const end = period?.endDate ?? month + '-31';
  const { results } = await env.HR_DB.prepare(
    teamAttendanceRows(await attendanceReportingTables(env.HR_DB)) +
    'SELECT t.work_date, t.branch_id, b.name AS branch_name, COUNT(*) AS events FROM report_rows t ' +
    'JOIN employees e ON e.employee_code = t.employee_code JOIN branches b ON b.branch_id = t.branch_id ' +
    "WHERE (? = '' OR e.payroll_group = ?) AND " + teamAttendanceScope +
    ' GROUP BY t.work_date, t.branch_id, b.name ' +
    'ORDER BY (SELECT COALESCE(MIN(o.display_order), 2147483647) FROM registration_options o WHERE o.branch_id = t.branch_id), ' +
    't.branch_id, t.work_date'
  ).bind(start, end, start, end, group, group, managementScope(reviewer), reviewer.payroll_group, reviewer.payroll_group).all();
  return response({ month, period, days: results });
}

async function teamAttendance(request, env, reviewer, subject) {
  if (!canManageTestStaff(env, reviewer)) return response({ error: 'review_access_required' }, 403);
  const { searchParams } = new URL(request.url);
  const workDate = searchParams.get('date') || bangkokWorkDate(new Date());
  const group = searchParams.get('group') ?? '';
  const employee = searchParams.get('employee') ?? '';
  const brandKey = searchParams.get('brand');
  const brand = Object.hasOwn(attendanceBrands, brandKey) ? attendanceBrands[brandKey] : null;
  if (brand?.ownerLegacyOnly && (reviewer.role !== 'OWNER' || searchParams.get('source') !== 'legacy')) {
    return response({ error: 'review_access_required' }, 403);
  }
  if (group && !['office', 'retail'].includes(group)) return response({ error: 'invalid_payroll_group' }, 400);
  if (group && reviewer.role !== 'OWNER' && group !== reviewer.payroll_group) return response({ error: 'review_access_required' }, 403);
  const parsed = new Date(workDate + 'T00:00:00Z');
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== workDate) {
    return response({ error: 'invalid_work_date' }, 400);
  }
  if (searchParams.get('source') === 'legacy') {
    if (!await canReadLegacyTeam(env, reviewer, subject)) {
      return response({ error: 'review_access_required' }, 403);
    }
    const tables = await attendanceReportingTables(env.HR_DB);
    const { results } = await env.HR_DB.prepare(
      `SELECT a.employee_code, a.check_type AS action, a.datetime AS recorded_at, a.branch_id,
         COALESCE(b.branch_name,a.branch_id) AS branch_name, e.first_name, e.last_name, e.nickname, a.photo_url AS photoUrl,
         ${tables.legacyApproval} AS approved_correction, ${tables.legacyApproval} AS approved_adjustment
       FROM ${tables.legacy} a
       LEFT JOIN legacy_archive_Branches b ON b.branch_id=a.branch_id
       LEFT JOIN legacy_archive_Employee_Master e ON e.employee_code=a.employee_code
       WHERE a.date >= ? AND a.date < date(?, '+1 day') ${employee ? 'AND a.employee_code = ?' : ''}
       AND ? IN ('all', ${branchPayroll('e.home_branch_id')}) AND ? IN ('all', ${branchPayroll('a.branch_id')})
       ${legacyAttendancePeopleScope(brand, reviewer)}
       ${brand ? 'AND e.home_branch_id ' + brand.legacy : ''}
       ORDER BY COALESCE(b._source_row,2147483647), a.branch_id, a.datetime, a._source_row`
    ).bind(workDate, workDate, ...(employee ? [employee] : []), managementScope(reviewer), managementScope(reviewer)).all();
    return response({ workDate, events: results.map(row => ({ ...row, photoUrl: reviewer.role === 'OWNER' && isLegacyPhotoUrl(row.photoUrl) ? row.photoUrl : null })) });
  }
  const events = await readTeamAttendance(env.HR_DB, reviewer, workDate, workDate, group);
  return response({ workDate, events: employee ? events.filter(row => row.employee_code === employee) : events });
}

async function readTeamAttendance(db, reviewer, start, end, group = '', includeOriginal = false) {
  const tables = await attendanceReportingTables(db);
  if (includeOriginal && tables.ready) {
    tables.staging = `(SELECT * FROM effective_attendance_events UNION ALL
      SELECT a.event_id, a.employee_code, a.branch_id, a.work_date, a.action, a.recorded_at, a.rowid
      FROM attendance_events a WHERE EXISTS (SELECT 1 FROM attendance_adjustment_events r
        WHERE r.source='staging' AND r.employee_code=a.employee_code AND r.work_date=a.work_date AND r.action=a.action))`;
  }
  const { results } = await db.prepare(
    teamAttendanceRows(tables) +
    'SELECT t.employee_code, t.action, t.recorded_at, t.branch_id, b.name AS branch_name, ' +
    't.work_date, ' +
    "CASE WHEN t.event_id GLOB 'REQUEST-*' OR t.event_id GLOB 'ADJUSTMENT-*' THEN 1 ELSE 0 END AS approved_correction, " +
    "CASE WHEN t.event_id GLOB 'ADJUSTMENT-*' THEN 1 ELSE 0 END AS approved_adjustment, " +
    'a.first_name, a.last_name, a.nickname FROM report_rows t ' +
    'JOIN employees e ON e.employee_code = t.employee_code JOIN branches b ON b.branch_id = t.branch_id ' +
    "LEFT JOIN employee_applications a ON e.employee_code = 'TEST-APP-' || a.application_id " +
    'WHERE (? = \'\' OR e.payroll_group = ?) AND ' + teamAttendanceScope + ' ' +
    'ORDER BY (SELECT COALESCE(MIN(o.display_order), 2147483647) FROM registration_options o WHERE o.branch_id = t.branch_id), ' +
    't.branch_id, t.work_date, t.recorded_at, t.row_order'
  ).bind(start, end, start, end, group, group, managementScope(reviewer), reviewer.payroll_group, reviewer.payroll_group).all();
  return results;
}

const retailManagerHistory = "e.employee_code IN ('EMP003','EMP004','EMP072')";
const privateOfficeHistory = "e.employee_code NOT IN ('EMP001','EMP003','EMP004','EMP058','EMP072')";

const attendanceBrands = {
  'retail-managers': { legacy: "IN ('OFFICE','HQ')", payroll: 'retail', ownerLegacyOnly: true },
  office: { legacy: "IN ('OFFICE','HQ')", staging: "= 'TEST-OFFICE'", payroll: 'office' },
  pikmee: { legacy: "GLOB 'P *'", staging: "GLOB 'TEST-P *'", payroll: 'retail' },
  cado: { legacy: "GLOB 'C *'", staging: "GLOB 'TEST-C *'", payroll: 'retail' },
};

function legacyAttendancePeopleScope(brand, reviewer) {
  if (brand?.ownerLegacyOnly) return ' AND ' + retailManagerHistory;
  const officeFilter = brand === attendanceBrands.office ? ' AND ' + privateOfficeHistory : '';
  return officeFilter + (reviewer.role === 'OWNER' ? '' : ' AND ' + legacyStaffOnly('e'));
}

async function teamAttendancePeople(request, env, reviewer, subject) {
  if (!canManageTestStaff(env, reviewer)) return response({ error: 'review_access_required' }, 403);
  const { searchParams } = new URL(request.url);
  const brandKey = searchParams.get('brand');
  const brand = Object.hasOwn(attendanceBrands, brandKey) ? attendanceBrands[brandKey] : null;
  const month = searchParams.get('month');
  const legacy = searchParams.get('source') === 'legacy';
  if (!brand || (month !== null && !/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month))) {
    return response({ error: 'invalid_attendance_filter' }, 400);
  }
  if ((brand.ownerLegacyOnly && (!legacy || reviewer.role !== 'OWNER')) ||
      (reviewer.role !== 'OWNER' && brand.payroll !== reviewer.payroll_group)) {
    return response({ error: 'review_access_required' }, 403);
  }
  if (legacy && !await canReadLegacyTeam(env, reviewer, subject)) {
    return response({ error: 'review_access_required' }, 403);
  }
  const db = env.HR_DB;
  const tables = legacy ? await attendanceReportingTables(db) : null;
  const { results: branches } = brand.ownerLegacyOnly ? {results:[]} : await db.prepare(legacy
    ? `SELECT branch_id, branch_name FROM legacy_archive_Branches WHERE branch_id ${brand.legacy} ORDER BY _source_row`
    : `SELECT b.branch_id, b.name AS branch_name FROM branches b WHERE b.branch_id ${brand.staging}
       ORDER BY (SELECT min(display_order) FROM registration_options WHERE branch_id=b.branch_id), b.branch_id`).all();
  const requestedBranch = searchParams.get('branch');
  const branch = brandKey === 'office' ? '' :
    branches.find(item => item.branch_id === requestedBranch)?.branch_id ?? branches[0]?.branch_id ?? '';
  const { results: people } = await db.prepare(legacy
    ? `SELECT e.employee_code, e.first_name, e.last_name, e.nickname, e.position, e.home_branch_id,
         ${brand.ownerLegacyOnly ? "'หัวหน้าหน้าร้าน' AS branch_name" : 'b.branch_name'}
       FROM legacy_archive_Employee_Master e
       LEFT JOIN legacy_archive_Branches b ON b.branch_id=e.home_branch_id
       WHERE e.home_branch_id ${brand.legacy} AND (? = '' OR e.home_branch_id = ?)
       ${legacyAttendancePeopleScope(brand, reviewer)}
       ORDER BY COALESCE((SELECT min(r.register_datetime) FROM legacy_archive_Employee_Registration r
         WHERE r.employee_code=e.employee_code AND r.register_datetime IS NOT NULL), e.created_at, '9999'),
         e._source_row, e.employee_code`
    : `SELECT e.employee_code, a.first_name, a.last_name, a.nickname, e.home_branch_id, b.name AS branch_name
       FROM employees e JOIN branches b ON b.branch_id=e.home_branch_id
       LEFT JOIN employee_applications a ON e.employee_code='TEST-APP-' || a.application_id
       WHERE e.active=1 AND e.role='STAFF' AND e.employee_code GLOB 'TEST-*'
       AND e.payroll_group = '${brand.payroll}' AND e.home_branch_id ${brand.staging}
       AND (? = '' OR e.home_branch_id = ?) ORDER BY COALESCE(a.submitted_at, '9999'), e.rowid`).bind(branch, branch).all();
  const requestedEmployee = searchParams.get('employee');
  const employee = people.some(person => person.employee_code === requestedEmployee) ? requestedEmployee : '';
  let period;
  let periods = [];
  if (legacy) {
    periods = await legacyPayrollPeriods(db, tables.ready);
    period = month ? periods.find(item => item.month === month) : periods.find(item => item.hasEvents) ?? periods[0];
    if (!period) return response({ error: 'legacy_period_unavailable' }, 404);
    if (brand.payroll === 'office') period = {...period, ...payrollWindow('office',period.month + '-01')};
  } else {
    const range = payrollWindow(brand.payroll, month ? month + '-01' : bangkokWorkDate(new Date()));
    period = { ...range, month: range.endDate.slice(0, 7) };
  }
  const { startDate, endDate } = period;
  let daily = [];
  if (legacy && people.length) {
    const employeeFilter = employee ? 'a.employee_code=?' : 'a.employee_code IN (SELECT value FROM json_each(?))';
    ({ results: daily } = await db.prepare(
      `SELECT a.employee_code, substr(a.date,1,10) AS work_date,
        min(CASE WHEN a.check_type='CHECK_IN' THEN a.datetime END) AS checkIn,
        max(CASE WHEN a.check_type='CHECK_OUT' THEN a.datetime END) AS checkOut
       FROM ${tables.legacy} a
       WHERE ${employeeFilter} AND a.date >= ? AND a.date < date(?, '+1 day')
       GROUP BY a.employee_code, substr(a.date,1,10)`
    ).bind(employee || JSON.stringify(people.map(person => person.employee_code)), startDate, endDate).all());
  } else if (!legacy) {
    const selectedCodes = new Set(people.filter(person => !employee || person.employee_code === employee).map(person => person.employee_code));
    const dailyMap = new Map();
    for (const row of await readTeamAttendance(db, reviewer, startDate, endDate, brand.payroll)) {
      if (!selectedCodes.has(row.employee_code)) continue;
      const key = row.employee_code + ':' + row.work_date;
      if (!dailyMap.has(key)) dailyMap.set(key, { employee_code: row.employee_code, work_date: row.work_date });
      const day = dailyMap.get(key);
      if (row.action === 'CHECK_IN' && (!day.checkIn || row.recorded_at < day.checkIn)) day.checkIn = row.recorded_at;
      if (row.action === 'CHECK_OUT' && (!day.checkOut || row.recorded_at > day.checkOut)) day.checkOut = row.recorded_at;
      if (row.action === 'LEAVE') day.leave = true;
    }
    daily = [...dailyMap.values()];
  }
  if (brand.payroll === 'office') for (const day of daily) {
    if (day.checkIn && day.checkOut && day.checkOut > day.checkIn) {
      try {
        if (isCompanyHoliday('office',day.work_date)) day.workMultiplier = 2;
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
      }
    }
  }
  const displayedPeople = brand.payroll === 'office' && !legacy ? await addOfficeDisplayCodes(db, people) : people;
  return response({ branches, branch, people:displayedPeople, employee, period, periods, daily });
}

const exportPeriodDate = new Intl.DateTimeFormat('th-TH', {
  timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric',
});
const exportWeekdays = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];

function exportTime(value) {
  if (!value) return null;
  // Excel date-time serial using the Bangkok wall clock.
  return (Date.parse(value) + 7 * 3600000) / 86400000 + 25569;
}

function attendanceExportSheets(roster, events, startDate, endDate, month, group) {
  const branches = new Map();
  const personAtBranch = (branchId, name, employee) => {
    if (!branches.has(branchId)) branches.set(branchId, { name, people: new Map() });
    const { people } = branches.get(branchId);
    if (!people.has(employee.employee_code)) people.set(employee.employee_code, { employee, days: new Map() });
    return people.get(employee.employee_code);
  };
  for (const person of roster) personAtBranch(person.branch_id, person.branch_name, person);
  for (const event of events) {
    if (!event.recorded_at || !['CHECK_IN', 'CHECK_OUT'].includes(event.action)) continue;
    const { days } = personAtBranch(event.branch_id, event.branch_name, event);
    if (!days.has(event.work_date)) days.set(event.work_date, {});
    const day = days.get(event.work_date);
    const key = event.action + (event.approved_correction ? '_APPROVED' : '');
    if (!day[key] || (event.action === 'CHECK_IN' ? event.recorded_at < day[key] : event.recorded_at > day[key])) {
      day[key] = event.recorded_at;
    }
  }
  if (!branches.size) branches.set(group, { name: group === 'office' ? 'ออฟฟิศ' : 'พิคมีและคาโด้', people: new Map() });
  const dates = [];
  for (let time = Date.parse(startDate); time <= Date.parse(endDate); time += 86400000) {
    const date = new Date(time);
    dates.push({ key: date.toISOString().slice(0, 10), weekday: date.getUTCDay(), day: date.getUTCDate() });
  }
  const period = 'งวดวันที่ ' + exportPeriodDate.format(new Date(startDate)) + ' - ' +
    exportPeriodDate.format(new Date(endDate)) + ' | งวด ' + month;
  return [...branches.values()].map(({ name, people }) => {
    const title = (value, style) => ({ values: [value], styles: Array(6).fill(style), merged: true });
    const blank = { values: [], styles: Array(6).fill(3) };
    const rows = [title('สาขา: ' + name, 1), title(period, 2), blank];
    for (const { employee, days } of people.values()) {
      const fullName = [employee.first_name, employee.last_name].filter(Boolean).join(' ');
      rows.push(title('ชื่อเล่น: ' + (employee.nickname || '') + '    ชื่อ-นามสกุล: ' + fullName +
        '    รหัสพนักงาน: ' + employee.employee_code, 4));
      rows.push({ values: ['วัน', 'วันที่', 'เวลาเข้า (จริง)', 'เวลาเข้า (แนน)', 'เวลาออก (จริง)', 'เวลาออก (แนน)'],
        styles: Array(6).fill(5) });
      for (const { key, weekday, day } of dates) {
        const time = days.get(key) ?? {};
        const dayStyle = weekday === 0 || weekday === 6 ? 11 : 7;
        rows.push({
          values: [exportWeekdays[weekday], day, exportTime(time.CHECK_IN), exportTime(time.CHECK_IN_APPROVED),
            exportTime(time.CHECK_OUT), exportTime(time.CHECK_OUT_APPROVED)],
          styles: [dayStyle, dayStyle, 12, time.CHECK_IN_APPROVED ? 8 : 9, 12, time.CHECK_OUT_APPROVED ? 8 : 9],
        });
      }
      rows.push(blank, blank);
    }
    return { name, rows };
  });
}

async function teamAttendanceExport(request, env, reviewer, subject) {
  if (reviewer.role !== 'OWNER' || !canManageTestStaff(env, reviewer)) return response({ error: 'review_access_required' }, 403);
  const { searchParams } = new URL(request.url);
  const group = searchParams.get('group');
  const month = searchParams.get('month');
  if (!['retail', 'office'].includes(group) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month ?? '')) {
    return response({ error: 'invalid_export_period' }, 400);
  }
  const { startDate, endDate } = payrollWindow(group, month + '-01');
  const legacy = searchParams.get('source') === 'legacy';
  if (legacy && (reviewer.role !== 'OWNER' || !await canPreviewLegacyRoster(env, reviewer, subject))) {
    return response({ error: 'review_access_required' }, 403);
  }
  const db = env.HR_DB;
  const groupBranch = group === 'office' ? attendanceBrands.office.legacy : "GLOB 'P *' OR e.home_branch_id GLOB 'C *'";
  const { results: roster } = await (legacy
    ? db.prepare(`SELECT e.employee_code, e.first_name, e.last_name, e.nickname,
        b.branch_id, b.branch_name
      FROM legacy_archive_Employee_Master e JOIN legacy_archive_Branches b ON b.branch_id=e.home_branch_id
      WHERE (e.home_branch_id ${groupBranch})
      ORDER BY b._source_row, e._source_row, e.employee_code`)
    : db.prepare(`SELECT e.employee_code, a.first_name, a.last_name, a.nickname,
        b.branch_id, b.name AS branch_name
      FROM employees e JOIN branches b ON b.branch_id=e.home_branch_id
      LEFT JOIN employee_applications a ON e.employee_code='TEST-APP-' || a.application_id
      WHERE e.payroll_group=? AND e.active=1 AND e.role='STAFF' AND e.employee_code GLOB 'TEST-*'
        AND b.branch_id GLOB 'TEST-*' AND (?=1 OR b.branch_id<>'TEST-OFFICE')
      ORDER BY COALESCE((SELECT min(display_order) FROM registration_options WHERE branch_id=b.branch_id),2147483647),
        b.branch_id, COALESCE(a.submitted_at,'9999'), e.rowid`).bind(group, Number(reviewer.role === 'OWNER'))
  ).all();
  let events;
  if (legacy) {
    const tables = await attendanceReportingTables(db);
    const logs = tables.ready ? `(SELECT _source_row, employee_code, branch_id, date, datetime, check_type,
      0 AS approved_correction FROM legacy_archive_Attendance_Log
      UNION ALL SELECT sequence, employee_code, branch_id, work_date,
        strftime('%Y-%m-%dT%H:%M:%S', recorded_at, '+7 hours'), action, 1
      FROM attendance_adjustment_events WHERE source='legacy')` :
      '(SELECT *, 0 AS approved_correction FROM legacy_archive_Attendance_Log)';
    const { results } = await db.prepare(
      `SELECT a.employee_code, e.first_name, e.last_name, e.nickname, a.branch_id,
        COALESCE(b.branch_name,a.branch_id) AS branch_name, substr(a.date,1,10) AS work_date,
        strftime('%Y-%m-%dT%H:%M:%fZ',a.datetime,'-7 hours') AS recorded_at,
        a.check_type AS action, a.approved_correction
       FROM ${logs} a
       LEFT JOIN legacy_archive_Branches b ON b.branch_id=a.branch_id
       LEFT JOIN legacy_archive_Employee_Master e ON e.employee_code=a.employee_code
       WHERE a.date>=? AND a.date<date(?, '+1 day')
       AND ${group === 'office' ? "a.branch_id IN ('HQ','OFFICE')" : "(a.branch_id GLOB 'P *' OR a.branch_id GLOB 'C *')"}
       ORDER BY COALESCE(b._source_row,2147483647), a.branch_id, a.date, a.datetime, a._source_row`
    ).bind(startDate, endDate).all();
    events = results;
  } else {
    events = await readTeamAttendance(db, reviewer, startDate, endDate, group, true);
  }
  return new Response(attendanceWorkbook(attendanceExportSheets(roster, events, startDate, endDate, month, group)), {headers: {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': 'attachment; filename="attendance-' + group + '-' + month + '.xlsx"',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  }});
}

async function reviewApplications(request, env, reviewer, operation) {
  const owner = reviewer.role === 'OWNER';
  if (!canManageTestStaff(env, reviewer)) {
    return response({ error: 'review_access_required' }, 403);
  }
  const db = env.HR_DB;
  const scope = "o.branch_id GLOB 'TEST-*' AND ? IN ('all', " + branchPayroll('o.branch_id') + ")";
  if (operation === 'application-document') {
    if (!owner) return response({error:'review_access_required'},403);
    const id = new URL(request.url).searchParams.get('id');
    const document = await db.prepare(
      'SELECT a.document_mime, a.document_bytes FROM employee_applications a ' +
      'JOIN registration_options o ON o.option_id = a.option_id ' +
      "WHERE a.application_id = ? AND a.status = 'PENDING' AND o.active = 1 AND " + scope
    ).bind(id, managementScope(reviewer)).first();
    if (!document) return response({ error: 'document_not_found' }, 404);
    const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf' }[document.document_mime];
    return new Response(new Uint8Array(document.document_bytes), { headers: {
      'Content-Type': document.document_mime,
      'Content-Disposition': 'attachment; filename="application.' + extension + '"',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    } });
  }
  if (operation === 'application-list') {
    const { results } = await db.prepare(
      "SELECT a.application_id, a.first_name, a.last_name, a.nickname, o.label, o.branch_id, a.document_type, a.mobile, a.contact_address, a.nationality, a.gender, a.birth_date, length(a.document_bytes)>0 AS document_present " +
      "FROM employee_applications a JOIN registration_options o ON o.option_id = a.option_id " +
      "WHERE a.status = 'PENDING' AND o.active = 1 AND " + scope + " ORDER BY a.submitted_at LIMIT 100"
    ).bind(managementScope(reviewer)).all();
    const visible = owner ? results : results.map(row => ({...staffContactSummary(row),
      application_id:row.application_id,label:row.label}));
    return response({ applications: visible, canAssignOfficeManager: owner });
  }
  const data = await request.json().catch(() => null);
  if (typeof data?.id !== 'string' || !['APPROVED', 'REJECTED'].includes(data.decision)) {
    return response({ error: 'invalid_review' }, 400);
  }
  const officeManager = data.role === 'OFFICE_MANAGER';
  if (officeManager && (!owner || data.decision !== 'APPROVED')) return response({ error:'review_access_required' }, 403);
  if (data.role != null && data.role !== 'OFFICE_MANAGER' && data.role !== 'STAFF') {
    return response({ error:'invalid_review' }, 400);
  }
  const reviewDate = new Date().toISOString().replace('Z', String(crypto.getRandomValues(new Uint32Array(1))[0]).padStart(10,'0') + 'Z');
  const change = db.prepare(
    "UPDATE employee_applications SET status = ?, reviewed_by = ?, reviewed_at = ? " +
    "WHERE application_id = ? AND status = 'PENDING' " +
    "AND NOT EXISTS (SELECT 1 FROM employees e WHERE e.line_user_id = employee_applications.line_user_id) " +
    "AND EXISTS (SELECT 1 FROM registration_options o WHERE o.option_id = employee_applications.option_id AND o.active = 1 AND " + scope + " AND (?=0 OR o.branch_id='TEST-OFFICE'))"
  ).bind(data.decision, reviewer.employee_code, reviewDate, data.id, managementScope(reviewer), Number(officeManager));
  const [result] = officeManager ? await db.batch([change, db.prepare(`UPDATE employees SET role='MANAGER'
    WHERE employee_code='TEST-APP-' || ? AND payroll_group='office' AND role='STAFF'
      AND EXISTS (SELECT 1 FROM employee_applications WHERE application_id=? AND status='APPROVED'
        AND reviewed_by=? AND reviewed_at=?)`).bind(data.id, data.id, reviewer.employee_code, reviewDate)]) : [await change.run()];
  return result.meta.changes === 1 ? response({ decision: data.decision }) : response({ error: 'review_conflict' }, 409);
}

async function officeBreak(request, env, employee) {
  if (employee.payroll_group !== 'office' || !employee.employee_code.startsWith('TEST-') ||
    (employee.role !== 'STAFF' && !isScopedManager(env, employee))) {
    return response({error:'office_break_access_required'},403);
  }
  const db = env.HR_DB;
  const state = () => db.prepare(`SELECT started_at AS startedAt,ended_at AS endedAt FROM office_breaks
    WHERE employee_code=? AND (ended_at IS NULL OR check_in_id=(SELECT event_id FROM attendance_events
      WHERE employee_code=? AND action='CHECK_IN' ORDER BY recorded_at DESC,rowid DESC LIMIT 1))
    ORDER BY ended_at IS NULL DESC,started_at DESC LIMIT 1`).bind(employee.employee_code,employee.employee_code).first();
  if (request.method === 'GET') return response({break:await state()});
  const {action} = await request.json().catch(() => ({})) ?? {};
  const now = new Date().toISOString();
  if (action === 'START') {
    const result = await db.prepare(`INSERT OR IGNORE INTO office_breaks(check_in_id,employee_code,started_at)
      SELECT event_id,employee_code,? FROM attendance_events
      WHERE employee_code=? AND event_id=(SELECT event_id FROM attendance_events WHERE employee_code=?
        ORDER BY recorded_at DESC,rowid DESC LIMIT 1)
      AND action='CHECK_IN' AND work_date=?`)
      .bind(now,employee.employee_code,employee.employee_code,bangkokWorkDate(new Date(now))).run();
    const current = await state();
    return result.meta.changes || (current && !current.endedAt)
      ? response({break:current}) : response({error:'office_break_start_unavailable'},409);
  }
  if (action === 'END') {
    await db.prepare('UPDATE office_breaks SET ended_at=? WHERE employee_code=? AND ended_at IS NULL')
      .bind(now,employee.employee_code).run();
    const current = await state();
    return current?.endedAt ? response({break:current}) : response({error:'office_break_not_started'},409);
  }
  return response({error:'invalid_office_break_action'},400);
}

const unmatchedCheckin = `NOT EXISTS (SELECT 1 FROM attendance_events o WHERE o.employee_code=i.employee_code
  AND o.work_date=i.work_date AND o.action='CHECK_OUT')`;

async function missedCheckout(db, employee, today) {
  if (employee.role !== 'STAFF' && !(employee.role === 'MANAGER' && employee.payroll_group === 'office')) return null;
  return await db.prepare(`SELECT i.event_id,i.work_date FROM attendance_events i
    WHERE i.employee_code=? AND i.action='CHECK_IN' AND i.work_date<? AND ${unmatchedCheckin}
    AND NOT EXISTS (SELECT 1 FROM checkout_requests r WHERE r.check_in_id=i.event_id)
    ORDER BY i.work_date,i.recorded_at DESC LIMIT 1`).bind(employee.employee_code,today).first();
}

async function requestCheckout(request, db, employee, onboardingOnly, scopedManager) {
  const officeManager = scopedManager && employee.payroll_group === 'office';
  if ((employee.role !== 'STAFF' && !officeManager) || !employee.employee_code.startsWith('TEST-')) {
    return response({ error: 'test_employee_required' }, 403);
  }
  const input = await request.json().catch(() => null);
  const time = input?.checkoutTime;
  const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
  if (typeof time !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(time) || !reason || reason.length > 500) {
    return response({ error: 'invalid_checkout_request' }, 400);
  }
  const end = Date.parse(time + ':00+07:00');
  if (!Number.isFinite(end) || new Date(end + 7 * 3600000).toISOString().slice(0, 16) !== time || end > Date.now()) {
    return response({ error: 'invalid_checkout_request' }, 400);
  }
  if (input.checkInId != null && (typeof input.checkInId !== 'string' || input.checkInId.length > 100)) {
    return response({error:'invalid_checkout_request'},400);
  }
  const latest = await db.prepare(`SELECT i.event_id,i.action,i.recorded_at,i.work_date FROM attendance_events i
    WHERE i.employee_code=? AND (? IS NULL OR i.event_id=?) ORDER BY i.recorded_at DESC,i.rowid DESC LIMIT 1`)
    .bind(employee.employee_code,input.checkInId ?? null,input.checkInId ?? null).first();
  if (latest?.action !== 'CHECK_IN' || end <= Date.parse(latest.recorded_at)) {
    return response({error:'shift_not_open_or_time_invalid'},409);
  }
  if ((onboardingOnly || officeManager) && latest.work_date >= bangkokWorkDate(new Date()) &&
    Date.now() - Date.parse(latest.recorded_at) < 11 * 3600000) {
    return response({error:'shift_not_open_or_time_invalid'},409);
  }
  const checkedOut = new Date(end).toISOString();
  await db.prepare(`INSERT INTO checkout_requests (check_in_id, employee_code, requested_checkout_at, reason, requested_at)
    SELECT i.event_id,i.employee_code,?,?,? FROM attendance_events i
    WHERE i.event_id=? AND i.employee_code=? AND ${unmatchedCheckin}
    AND NOT EXISTS (SELECT 1 FROM attendance_events n WHERE n.employee_code=i.employee_code
      AND n.action='CHECK_IN' AND n.recorded_at>i.recorded_at AND n.recorded_at<=?)
    ON CONFLICT (check_in_id) DO NOTHING`)
    .bind(checkedOut,reason,new Date().toISOString(),latest.event_id,employee.employee_code,checkedOut).run();
  const saved = await db.prepare('SELECT decision FROM checkout_requests WHERE check_in_id = ?')
    .bind(latest.event_id).first();
  return saved ? response({ decision: saved.decision }) : response({ error: 'shift_not_open_or_time_invalid' }, 409);
}

async function reviewCheckout(request, env, viewer, list) {
  if (!canManageTestStaff(env, viewer)) {
    return response({ error: 'review_access_required' }, 403);
  }
  const db = env.HR_DB;
  if (list) {
    const { results } = await db.prepare(
      "SELECT r.check_in_id, r.employee_code, r.requested_checkout_at, r.reason, r.decision, " +
      "a.recorded_at AS check_in_at, a.work_date, b.name AS branch_name, p.nickname, p.first_name, p.last_name " +
      "FROM checkout_requests r JOIN employees e ON e.employee_code = r.employee_code " +
      "JOIN attendance_events a ON a.event_id = r.check_in_id JOIN branches b ON b.branch_id = a.branch_id " +
      "LEFT JOIN employee_applications p ON e.employee_code = 'TEST-APP-' || p.application_id " +
      "WHERE (?='all' OR (e.payroll_group=? AND e.role='STAFF')) ORDER BY r.requested_at DESC LIMIT 100"
    ).bind(managementScope(viewer),viewer.payroll_group).all();
    return response({ requests: await addOfficeDisplayCodes(db, results) });
  }
  const data = await request.json().catch(() => null);
  if (typeof data?.id !== 'string' || !['APPROVED', 'REJECTED'].includes(data.decision)) {
    return response({ error: 'invalid_review' }, 400);
  }
  const reviewedAt = new Date().toISOString();
  const review = db.prepare(
    "UPDATE checkout_requests SET decision=?,reviewed_by=?,reviewed_at=? WHERE check_in_id=? AND decision='PENDING' " +
    "AND EXISTS (SELECT 1 FROM employees e WHERE e.employee_code=checkout_requests.employee_code AND (?='all' OR (e.payroll_group=? AND e.role='STAFF'))) " +
    "AND (?='REJECTED' OR EXISTS (SELECT 1 FROM attendance_events i WHERE i.event_id=checkout_requests.check_in_id " +
    "AND i.action='CHECK_IN' AND checkout_requests.requested_checkout_at>i.recorded_at AND " + unmatchedCheckin +
    " AND NOT EXISTS (SELECT 1 FROM attendance_events n WHERE n.employee_code=i.employee_code AND n.action='CHECK_IN' " +
    "AND n.recorded_at>i.recorded_at AND n.recorded_at<=checkout_requests.requested_checkout_at)))"
  ).bind(data.decision,viewer.employee_code,reviewedAt,data.id,managementScope(viewer),viewer.payroll_group,data.decision);
  const insert = db.prepare(`INSERT OR IGNORE INTO attendance_events
    (event_id,employee_code,idempotency_key,action,work_date,recorded_at,branch_id)
    SELECT 'REQUEST-'||i.event_id,i.employee_code,'REQUEST-'||i.event_id,'CHECK_OUT',
      i.work_date,r.requested_checkout_at,i.branch_id
    FROM checkout_requests r JOIN attendance_events i ON i.event_id=r.check_in_id
    WHERE r.check_in_id=? AND r.decision='APPROVED' AND r.reviewed_by=? AND r.reviewed_at=?`)
    .bind(data.id,viewer.employee_code,reviewedAt);
  const [result] = await db.batch(data.decision === 'APPROVED' ? [review,insert] : [review]);
  return result.meta.changes === 1 ? response({decision:data.decision}) : response({error:'review_conflict'},409);
}

const attendanceMessages = {
  CHECK_IN: [
    'สวัสดี ☀️ ดีใจที่ได้ทำงานด้วยกันอีกวันนะ',
    'ขอบคุณที่มาช่วยกันวันนี้ ขอให้เริ่มงานอย่างสบายใจนะ 🌿',
    'วันนี้ค่อย ๆ ทำทีละอย่างนะ ถ้ามีอะไรติดขัด เราช่วยกันได้ 💚',
    'ยินดีต้อนรับนะ ขอให้วันนี้มีเรื่องดี ๆ ให้ยิ้มได้บ้าง 😊',
    'พร้อมเริ่มอีกวันแล้ว ขอบคุณที่เป็นส่วนหนึ่งของทีมนะ 🍓',
    'ขอให้วันนี้งานราบรื่น และมีเวลาพักดื่มน้ำด้วยนะ 🍊',
    'ดีใจที่ได้เจอกัน ขอให้วันนี้ผ่านไปด้วยดีนะ 🌤️',
    'งานของคุณช่วยให้ทีมเดินต่อได้ ขอบคุณที่มาช่วยกันนะ 💚',
    'เริ่มงานตามจังหวะของตัวเองได้เลย ขอเป็นกำลังใจให้นะ 🌱',
    'ขอให้วันนี้เจอเรื่องดี ๆ และมีเพื่อนร่วมงานช่วยกันนะ 😊',
    'ขอบคุณที่อยู่ด้วยกันอีกวัน ขอให้วันนี้ใจดีกับคุณนะ 🌷',
    'ขอให้วันนี้มีทั้งงานที่ราบรื่นและช่วงพักที่สบายใจนะ 🍃',
    'มาแล้วใช่ไหม ยินดีต้อนรับนะ ขอให้วันนี้เป็นวันที่ดีของคุณ ☀️',
    'สวัสดีตอนเริ่มงานนะ ขอให้วันนี้เจอเรื่องดี ๆ สักเรื่อง 🍋',
    'ขอบคุณที่มาช่วยดูแลร้านและดูแลกันนะ 🍊',
    'ดีใจที่ได้เริ่มวันใหม่ด้วยกัน ขอให้งานวันนี้ผ่านไปอย่างราบรื่น 🌿',
    'ถ้าวันนี้มีหลายอย่างให้ทำ ค่อย ๆ เริ่มจากอย่างหนึ่งนะ 🧡',
    'ขอให้ได้เจอลูกค้าน่ารักและมีเวลาพักระหว่างวันนะ 🍓',
    'สวัสดีจ้า พร้อมเมื่อไหร่ค่อยเริ่มนะ เป็นกำลังใจให้ 😊',
    'ขอบคุณที่ตั้งใจมาทำงาน วันนี้มีอะไรลำบากบอกกันได้นะ 🤝',
    'ยินดีต้อนรับ ขอให้เริ่มวันด้วยใจสบาย ๆ นะ 🍐',
    'ขอให้วันนี้มีเรื่องให้ภูมิใจในงานของตัวเองสักอย่างนะ ✨',
    'ขอบคุณที่มาเติมแรงให้ทีมอีกวัน ขอให้วันนี้เป็นวันที่ดี 🌤️',
    'วันนี้ขอให้การเตรียมงานและดูแลลูกค้าราบรื่นนะ 🍈',
    'ถ้าวันนี้งานเยอะ แบ่งกันทำได้เสมอนะ เราอยู่ทีมเดียวกัน 💚',
    'ขอให้วันนี้มีรอยยิ้ม และมีเวลาหยุดพักเมื่อเหนื่อยนะ 🌼',
    'สวัสดีจ้า ดีใจที่ได้เจอกัน ขอให้วันนี้เริ่มต้นแบบสบาย ๆ 🥑',
    'ความใส่ใจของคุณช่วยให้ร้านน่าอยู่ขึ้นทุกวัน ขอบคุณนะ 🍎',
    'ขอให้เจอเพื่อนร่วมงานใจดีและมีเรื่องให้หัวเราะบ้างนะ 😄',
    'เริ่มงานด้วยจังหวะของตัวเองได้เลย ขอให้วันนี้ผ่านไปด้วยดี 🍇',
  ],
  CHECK_OUT: [
    'ขอบคุณสำหรับวันนี้นะ เดินทางกลับบ้านปลอดภัย 🚗',
    'เก่งมากเลยที่ผ่านวันนี้มาได้ กลับถึงบ้านแล้วพักให้เต็มที่นะ 🌙',
    'ถ้าวันนี้เหนื่อย ขอให้คืนนี้ได้พัก พรุ่งนี้ค่อยเริ่มใหม่ด้วยกันนะ 💚',
    'ขอบคุณที่ช่วยทีมมาตลอดวันนี้ ถึงเวลาพักแล้วนะ 🍃',
    'เดินทางดี ๆ นะ ขอให้คืนนี้มีเวลาทำอะไรที่ชอบบ้าง 🌟',
    'ขอบคุณสำหรับทุกอย่างที่ช่วยกันทำในวันนี้ กลับบ้านดี ๆ นะ 🏡',
    'วันนี้ทำมามากแล้ว หาอะไรอร่อย ๆ กินแล้วพักนะ 🍊',
    'ขอบคุณที่ดูแลทั้งงานและคนรอบตัว วันนี้อย่าลืมดูแลตัวเองด้วยนะ 💛',
    'ขอให้ทางกลับบ้านราบรื่น ขอบคุณที่มาช่วยกันอีกวันนะ 🌙',
    'เลิกงานแล้ว วางเรื่องงานไว้ก่อนก็ได้นะ พักให้สบายใจ 🌿',
    'ขอบคุณนะ งานวันนี้ผ่านไปได้เพราะทุกคนช่วยกัน รวมถึงคุณด้วย 💚',
    'ถ้าวันนี้มีเรื่องยาก ๆ เราเห็นความพยายามของคุณนะ กลับบ้านดี ๆ ครับ 🌤️',
    'จบงานวันนี้แล้ว ขอให้กลับถึงบ้านอย่างปลอดภัยและหลับสบาย 🏡',
    'วันนี้ขอบคุณที่ช่วยดูแลร้านนะ ขอให้กลับถึงบ้านโดยปลอดภัย 🍊',
    'ขอให้มื้อเย็นอร่อยและได้นอนหลับเต็มอิ่มนะ 🌙',
    'วันนี้ทำมามากแล้ว กลับไปพักตัวพักใจกันนะ 🏡',
    'ขอบคุณที่ช่วยลูกค้าและช่วยเพื่อนร่วมทีมตลอดวันนี้ 💚',
    'เลิกงานแล้ว ขอให้ช่วงเย็นมีเวลาเป็นของตัวเองนะ 🌿',
    'เดินทางกลับดี ๆ นะ ขอให้รถไม่ติดและถึงบ้านสบาย ๆ 🚗',
    'วันนี้เหนื่อยได้ พักได้ ขอบคุณที่ผ่านวันนี้มาด้วยกันนะ 🧡',
    'ขอบคุณทั้งงานเล็กและงานใหญ่ที่ช่วยดูแลวันนี้นะ 🍓',
    'กลับบ้านแล้วหาอะไรอร่อย ๆ กินให้หายเหนื่อยนะ 🍍',
    'ขอให้คืนนี้สงบและพรุ่งนี้มีเรื่องดี ๆ รออยู่นะ ✨',
    'อีกหนึ่งวันผ่านไปแล้ว ขอบคุณที่ช่วยกันจนจบนะ 🙌',
    'ขอให้กลับถึงบ้านไว ๆ แล้วได้พักในแบบที่ชอบ 🌼',
    'ถ้าวันนี้หนักหน่อย คืนนี้พักให้พอนะ พรุ่งนี้ค่อยเริ่มใหม่ 🌱',
    'ขอบคุณที่ใส่ใจกับงานวันนี้ เจอกันใหม่เมื่อถึงกะนะ 🍐',
    'ขอบคุณที่ลงแรงให้ทีม ขอให้ทางกลับบ้านราบรื่น 🥑',
    'วันนี้พอแค่นี้ได้แล้ว พักผ่อนนะ แล้วพบกันใหม่ 💚',
    'ขอให้กลับบ้านปลอดภัยและมีเรื่องดี ๆ ปิดท้ายวันนะ 🍋',
  ],
};

async function attendanceConfirmation(db, employeeCode, subject, event) {
  const date = bangkokWorkDate(new Date(event.recorded_at));
  const day = Date.parse(date + 'T00:00:00Z') / 86400000;
  const offset = [...employeeCode].reduce((hash, character) => hash + character.codePointAt(0), 0);
  const choices = attendanceMessages[event.action];
  const appreciation = { message: choices[((day + offset) % choices.length + choices.length) % choices.length], occasions: [] };
  if (event.action === 'CHECK_IN') {
    try {
      const approved = await db.prepare("SELECT 1 FROM sqlite_schema WHERE name='profile_changes'").first()
        ? await approvedRegistrationProfile(db,employeeCode) : null;
      const application = approved ?? await db.prepare(
        "SELECT birth_date,birthday_greeting FROM employee_applications WHERE line_user_id = ? AND status = 'APPROVED' AND birthday_greeting = 1"
      ).bind(subject).first();
      if (application?.birthday_greeting && application.birth_date && application.birth_date.slice(5, 10) === date.slice(5, 10)) {
        appreciation.occasions.push('🎂 สุขสันต์วันเกิดนะ ขอให้ปีนี้มีแต่เรื่องดี ๆ เข้ามา ดีใจที่มีคุณอยู่กับทีมของเรา');
      }
      const archive = await db.prepare(
        "SELECT 1 AS available FROM sqlite_schema WHERE type = 'table' AND name = 'legacy_archive_Employee_Master'"
      ).first();
      if (archive) {
        const { results } = await db.prepare(
          'SELECT start_date FROM legacy_archive_Employee_Master WHERE line_uid = ? LIMIT 2'
        ).bind(subject).all();
        const startDate = results.length === 1 && typeof results[0].start_date === 'string'
          ? results[0].start_date.slice(0, 10) : '';
        const years = Number(date.slice(0, 4)) - Number(startDate.slice(0, 4));
        if (validLeaveDate(startDate) && years > 0 && startDate.slice(5) === date.slice(5)) {
          appreciation.occasions.push('🎉 วันนี้ครบ ' + years + ' ปีที่เราทำงานด้วยกัน ขอบคุณสำหรับทุกวันที่มาช่วยกันนะ คุณเป็นคนสำคัญของทีมเรา');
        }
      }
    } catch {
      // Optional greetings must never change the outcome of recorded attendance.
    }
  }
  return response({ event, appreciation });
}

function distanceMeters(latitude, longitude, branch) {
  const radians = Math.PI / 180;
  const a = Math.sin((latitude - branch.latitude) * radians / 2) ** 2 +
    Math.cos(latitude * radians) * Math.cos(branch.latitude * radians) *
    Math.sin((longitude - branch.longitude) * radians / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, a)));
}

async function closestRetailBranch(db, latitude, longitude) {
  const archive = await db.prepare(`SELECT count(*)=2 AS available FROM pragma_table_info('legacy_archive_Branches')
    WHERE name IN ('latitude','longitude')`).first();
  const legacy = archive?.available === 1 ? `LEFT JOIN legacy_archive_Branches a ON 'TEST-' || a.branch_id=b.branch_id` : '';
  const latitudeSql = archive?.available === 1 ? 'COALESCE(b.latitude, a.latitude)' : 'b.latitude';
  const longitudeSql = archive?.available === 1 ? 'COALESCE(b.longitude, a.longitude)' : 'b.longitude';
  const { results } = await db.prepare(`SELECT b.branch_id, b.name,
    CAST(${latitudeSql} AS REAL) AS latitude, CAST(${longitudeSql} AS REAL) AS longitude FROM branches b ${legacy}
    WHERE (b.branch_id GLOB 'TEST-P *' OR b.branch_id GLOB 'TEST-C *')
      AND ${latitudeSql} BETWEEN -90 AND 90 AND ${longitudeSql} BETWEEN -180 AND 180
    ORDER BY b.branch_id`).all();
  let nearest = null;
  for (const branch of results) {
    const distance = distanceMeters(latitude, longitude, branch);
    if (!nearest || distance < nearest.distance) nearest = {...branch, distance};
  }
  return nearest;
}

async function recordTestAttendance(request, db, employee, subject, manager, staffChangesReady) {
  if ((!manager && employee.role !== 'STAFF') || !employee.employee_code.startsWith('TEST-') ||
      !employee.home_branch_id.startsWith('TEST-')) {
    return response({ error: 'test_employee_required' }, 403);
  }

  const reader = request.body?.getReader();
  let body = '';
  if (!reader) return response({ error: 'invalid_attendance_request' }, 400);
  const decoder = new TextDecoder();
  let bytes = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > 205000) {
      await reader.cancel();
      return response({ error: 'selfie_too_large' }, 413);
    }
    body += decoder.decode(value, { stream: true });
  }
  let data;
  try { data = JSON.parse(body + decoder.decode()); }
  catch { return response({ error: 'invalid_attendance_request' }, 400); }
  const { action, key, latitude, longitude, accuracy, selfie } = data ?? {};
  if (!['CHECK_IN', 'CHECK_OUT'].includes(action) || typeof key !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(key)) {
    return response({ error: 'invalid_attendance_request' }, 400);
  }

  const previous = await db.prepare(
    'SELECT event_id, action, work_date, recorded_at, latitude, longitude FROM attendance_events WHERE employee_code = ? AND idempotency_key = ?'
  ).bind(employee.employee_code, key).first();
  const confirmAttendance = async (event, nearestName) => {
    const result = await attendanceConfirmation(db, employee.employee_code, subject,
      {event_id:event.event_id, action:event.action, work_date:event.work_date, recorded_at:event.recorded_at});
    const payload = await result.json();
    const missed = event.action === 'CHECK_IN' ? await missedCheckout(db,employee,event.work_date) : null;
    return response({...payload, ...(manager ? {closestBranch:nearestName ?? null} : {}), missed});
  };
  if (previous) {
    if (previous.action !== action) return response({ error:'attendance_conflict' }, 409);
    const nearest = manager && employee.payroll_group !== 'office' && Number.isFinite(previous.latitude) && Number.isFinite(previous.longitude)
      ? await closestRetailBranch(db, previous.latitude, previous.longitude) : null;
    return confirmAttendance(previous, nearest?.name);
  }

  const hasCoordinates = [latitude, longitude, accuracy].every(Number.isFinite) &&
    Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 && accuracy >= 0;
  const requiresBranchLocation = !manager || employee.payroll_group === 'office';
  if (requiresBranchLocation && (!hasCoordinates || accuracy > 100)) return response({ error:'gps_accuracy_required' }, 422);
  if (manager && !hasCoordinates && [latitude, longitude, accuracy].some(value => value != null)) {
    return response({ error:'gps_accuracy_required' }, 422);
  }
  if (requiresBranchLocation) {
    if (typeof selfie !== 'string' || selfie.length > 200000 || selfie.length % 4 !== 0 ||
        !/^\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(selfie)) return response({ error:'selfie_required' }, 422);
    const jpeg = atob(selfie);
    if (!jpeg.endsWith(String.fromCharCode(255, 217))) return response({ error:'selfie_required' }, 422);
  }
  const now = new Date();
  const today = bangkokWorkDate(now);
  const latest = await db.prepare(
    'SELECT event_id, action, work_date, recorded_at, branch_id FROM attendance_events WHERE employee_code = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 1'
  ).bind(employee.employee_code).first();
  const temporary = !manager && staffChangesReady ? await db.prepare(`SELECT t.branch_id FROM staff_changes t
    WHERE t.account_code=? AND t.kind='temporary' AND t.start_date<=? AND t.end_date>=?
      AND NOT EXISTS (SELECT 1 FROM staff_changes p WHERE p.account_code=t.account_code
        AND p.kind='permanent' AND p.start_date<=? AND p.rowid>t.rowid)
    ORDER BY t.rowid DESC LIMIT 1`).bind(employee.employee_code, today, today, today).first() : null;
  const nearest = manager && !requiresBranchLocation && hasCoordinates ? await closestRetailBranch(db, latitude, longitude) : null;
  const attendanceBranch = !requiresBranchLocation ? nearest?.branch_id ?? employee.home_branch_id :
    action === 'CHECK_OUT' && latest?.action === 'CHECK_IN' ? latest.branch_id : temporary?.branch_id ?? employee.home_branch_id;
  if (requiresBranchLocation) {
    const branch = await db.prepare('SELECT latitude, longitude, radius_m FROM branches WHERE branch_id = ?')
      .bind(attendanceBranch).first();
    if (!branch || ![branch.latitude, branch.longitude, branch.radius_m].every(Number.isFinite) || branch.radius_m <= 0) {
      return response({ error:'branch_gps_unavailable' }, 503);
    }
    if (distanceMeters(latitude, longitude, branch) > branch.radius_m) return response({ error:'outside_branch' }, 422);
  }
  if (action === 'CHECK_IN' && latest?.action === 'CHECK_IN' && (latest.work_date===today || (manager && employee.payroll_group!=='office'))) {
    return response({ error: 'attendance_conflict', event: latest }, 409);
  }
  const workDate = action === 'CHECK_OUT' && latest?.action === 'CHECK_IN' ? latest.work_date : today;
  if (!manager && action === 'CHECK_OUT' && latest?.action === 'CHECK_IN') {
    const elapsed = Math.floor((now.getTime() - Date.parse(latest.recorded_at)) / 60000);
    if (elapsed < 540 && data.confirmedCheckIn !== latest.event_id) {
      return response({ error: 'confirm_early_checkout', remaining_minutes: 540 - elapsed, check_in_id: latest.event_id }, 409);
    }
  }

  await db.prepare(
    "INSERT INTO attendance_events (event_id, employee_code, idempotency_key, action, work_date, recorded_at, branch_id, latitude, longitude, accuracy_m, selfie_jpeg_base64) " +
    "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE COALESCE((SELECT action FROM attendance_events WHERE employee_code = ? " +
    "AND work_date = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 1), '') = ? " +
    "AND (? = 'CHECK_IN' OR (SELECT event_id FROM attendance_events WHERE employee_code = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 1) = ?) " +
    "AND EXISTS (SELECT 1 FROM employees WHERE employee_code = ? AND active = 1) " +
    "ON CONFLICT (employee_code, idempotency_key) DO NOTHING"
  ).bind(crypto.randomUUID(), employee.employee_code, key, action, workDate, now.toISOString(),
    attendanceBranch, latitude ?? null, longitude ?? null, accuracy ?? null, requiresBranchLocation ? selfie : null, employee.employee_code, workDate, action === 'CHECK_IN' ? '' : 'CHECK_IN',
    action, employee.employee_code, latest?.event_id ?? '', employee.employee_code).run();

  const event = await db.prepare(
    'SELECT event_id, action, work_date, recorded_at FROM attendance_events WHERE employee_code = ? AND idempotency_key = ?'
  ).bind(employee.employee_code, key).first();
  if (!event || event.action !== action) {
    const alreadyRecorded = await db.prepare(
      'SELECT action, work_date, recorded_at FROM attendance_events WHERE employee_code = ? AND work_date = ? AND action = ? ORDER BY recorded_at DESC LIMIT 1'
    ).bind(employee.employee_code, workDate, action).first();
    return response({ error: 'attendance_conflict', event: alreadyRecorded ?? null }, 409);
  }
  return confirmAttendance(event, nearest?.name);
}

function liffPage(env, previewPage = null, previewBranches = []) {
  const profilePreview = previewPage === "profile" || previewPage === "staff-profile";
  const registrationPreview = previewPage === "registration";
  if (env.HR_ENVIRONMENT !== 'staging' || !/^\d+-[A-Za-z0-9]+$/.test(env.HR_LIFF_ID ?? '')) {
    return new Response(null, { status: 404 });
  }
  return new Response(`<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HR for All</title>
<style>
  :root { color-scheme: light; font: 16px/1.6 system-ui, "Leelawadee UI", sans-serif; color: #234036; background: #fffaf0; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; min-height: 100vh; background: radial-gradient(ellipse at top right, #ffecd2, transparent 50%), #f5faef; }
  main { max-width: 1000px; margin: auto; padding: clamp(12px, 3vw, 30px) clamp(12px, 4vw, 34px) 48px; }
  .brand { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 15px; }
  .brand strong { font-size: 1.18rem; }
  .brand-mark { display: grid; place-items: center; inline-size: 40px; block-size: 40px; border-radius: 14px; background: #ddefc8; }
  .brand select { font: inherit; font-size: .875rem; background: #fff; border: 1px solid #9caf99; border-radius: 10px; padding: 7px; }
  .brand span { color: #516450; font-size: .875rem; }
  .brand select { margin-inline-start: auto; min-height: 40px; }
  .hero { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: clamp(17px, 4vw, 35px); border-radius: 26px;
    background: linear-gradient(115deg, #def2ca, #fff2cc 83%); border: 1px solid #cbdfb4; }
  .fruit { display: grid; place-items: center; flex: 0 0 auto; width: clamp(58px, 13vw, 120px); aspect-ratio: 1;
    border-radius: 44% 56% 52% 48%; background: #fff9e8; font-size: clamp(1.6rem, 5vw, 3.2rem); transform: rotate(9deg); }
  h1, h2, p { margin: 0; }
  h1 { font-size: clamp(1.35rem, 5.6vw, 2.3rem); line-height: 1.35; }
  h2 { font-size: 1.25rem; }
  .hero p { margin-top: 8px; }
  .card { min-width: 0; background: #fff; border: 1px solid #dae7d4; border-radius: 22px; padding: clamp(14px, 3vw, 24px); margin-top: 14px; box-shadow: 0 10px 25px #273d2410; }
  main > .card, #my-profile > .card { border-color: #e4e8d9; box-shadow: 0 10px 30px #37564412; }
  main > .card > h2, #my-profile > .card > h2 { margin-bottom: .6rem; color: #234636; }
  main > .card:nth-of-type(3n+1), #my-profile > .card:nth-child(3n+1) { border-top: 3px solid #bcd6ab; }
  main > .card:nth-of-type(3n+2), #my-profile > .card:nth-child(3n+2) { border-top: 3px solid #f0c48c; }
  main > .card:nth-of-type(3n), #my-profile > .card:nth-child(3n) { border-top: 3px solid #e8c8ce; }
  .menu-tile, .clock-actions button { transition: transform .18s ease, box-shadow .18s ease; }
  @media (hover: hover) { .menu-tile:hover, .clock-actions button:hover { transform: translateY(-2px); box-shadow: 0 5px 12px #3756441c; } }
  @media (prefers-reduced-motion: reduce) { .menu-tile, .clock-actions button { transition: none; transform: none; } }
  button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible { outline: 2px solid #577451; outline-offset: 2px; }
  .profile-intro { background: linear-gradient(120deg, #edf6df, #fff3dc 78%); }
  .profile-intro .fruit { width: clamp(50px, 12vw, 84px); font-size: clamp(1.6rem, 4vw, 2.55rem); }
  .profile-intro h2 { margin: 0; }
  .profile-topline { display:flex; justify-content:space-between; align-items:center; gap:.85rem; margin-bottom:.8rem; }
  .profile-intro .profile-topline { border-radius: 18px; padding: 1rem; background:
    radial-gradient(circle at 85% 15%, #fff7d1 0 3px, transparent 4px) 0 0 / 32px 32px,
    linear-gradient(120deg,#e2f5e9,#fff4db 58%,#ffe8ed); border: 1px solid #e2ead9; }
  .profile-intro .profile-topline p { margin: .35rem 0 0; color: #345b47; }
  #profile-edit { background: #a6324b; color: white; }
  #profile-form { border-radius: 14px; padding: .9rem; border: 1px solid #ecd1d8; background: #fff8f8; }
  .fruit-header {
    display:flex; align-items:center; justify-content:space-between; gap:.75rem;
    padding:.85rem 1rem; margin-bottom:.85rem; border:1px solid #ebd9ae; border-radius:16px;
    background:radial-gradient(circle at 88% 24%, #fff8dc 0 32px, transparent 33px),
      linear-gradient(120deg,#edf7df,#fff0ce 70%,#ffe0bd);
  }
  .fruit-header h2 { margin:0; }
  .fruit-header .fruit { font-size:clamp(1.6rem, 6vw, 2.35rem); line-height:1; }
  #registration input:not([type="file"]), #registration select { min-height:44px; }
  #registration button[type="submit"] { margin-top:.55rem; }
  #test-attendance .clock-actions [data-test-action="CHECK_IN"] { background:#215849; color:white; }
  #test-attendance .clock-actions [data-test-action="CHECK_OUT"] { background:#fff1d4; color:#6b3e1c; border:1px solid #dfbc7e; }
  .application-card h3 { margin:0 0 .65rem; padding:.6rem .75rem; border-radius:10px; background:#e9f5e8; color:#224e3b; overflow-wrap:anywhere; }
  .application-card .staff-fields { border-radius:10px; overflow:hidden; border:1px solid #dbe7d7; }
  .registration-address { min-width:0; margin:.85rem 0; padding:.7rem .8rem .85rem; border:1px solid #a7c5ac; border-radius:12px; }
  .registration-birthday { display:grid; grid-template-columns:minmax(0, .7fr) minmax(0, 1.5fr) minmax(0, 1fr); gap:.5rem; }
  .registration-address legend { padding:0 .35rem; font-weight:700; color:#175444; }
  .registration-address .hint { margin:0 0 .55rem; }
  .registration-address .field-grid { gap:.35rem .8rem; }
  #registration select, #registration textarea { border-color:#a7c5ac; }
  #registration [name="option"] optgroup { font-weight:700; color:#175444; }
  #registration [name="option"] optgroup + optgroup { border-top:1px solid #a7c5ac; }
  #profile-back, #profile-edit { width:auto; margin:.5rem .35rem .5rem 0; }
  #profile-back { display:block; margin:0 0 12px; }
  .profile-metric { display:inline-block; background:#fff1d8; border-radius:12px;
    color:#5a3d2b; padding:.5rem .8rem; margin-bottom:.5rem; font-weight:700; }
  .hint { color: #516450; margin: 4px 0 14px; }
  button, input { min-height: 48px; font: inherit; border-radius: 14px; }
  button { width: 100%; border: 1px solid transparent; padding: 10px 14px; background: #2c623b; color: white; font-weight: 700; cursor: pointer; }
  button:disabled { opacity: .65; cursor: wait; }
  :focus-visible { outline: 3px solid #235d4b; outline-offset: 3px; }
  .actions { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(142px, 100%), 1fr)); gap: 10px; }
  .checkout { background: #ffe0a7; color: #55351d; border-color: #f3ce90; }
  .menu-group { margin-top: 16px; }
  .menu-group h3 { margin: 0 0 8px; font-size: 1rem; color: #36513c; }
  .menu-group .actions { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .menu-tile { min-height:84px; overflow-wrap:anywhere; text-align: left; background: #eef6e8; border-color: #d2e4cb; color: #21482d; }
  #staff-source-filter, .approval-role { display:grid; gap:6px; padding:12px; border:1px solid #dbe9df; border-radius:16px; background:#f1f7f3; }
  #staff-source-filter[hidden] { display:none; }
  #staff-source-filter select, .approval-role select { display:block; width:100%; min-width:0; min-height:46px; border-radius:12px; }
  .application-card > h3 { margin:0 0 12px; overflow-wrap:anywhere; }
  .application-controls { display:grid; gap:12px; margin-top:16px; }
  .application-controls .actions { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .application-controls .actions button { margin:0; }
  .approval-role { color:#254939; font-weight:650; }
  .approval-role select { padding:8px 10px; border:1px solid #b9cfbf; background:#fff; color:#183a2a; font:inherit; font-weight:400; }
  .application-document { background:#edf5f0; color:#244c36; border-color:#cbded2; }
  .application-reject { background:#fff7f5; color:#8a4137; border-color:#e9ccc6; }
  .menu-tile small { display: block; margin-top: 3px; color: #516450; font-weight: 400; }
  .menu-group:nth-child(3n+2) .menu-tile { background: #fff1dc; border-color: #f0d6b1; color: #573a23; }
  .menu-group:nth-child(3n) .menu-tile { background: #faeced; border-color: #ecd4d8; color: #5e3944; }
  .clock-actions button { min-height: 56px; }
  .clock-note { margin-top: 10px; font-size: .88rem; }
  [role="status"]:not(:empty) { overflow-wrap: anywhere; }
  #clock-status:not(:empty) { margin:10px 0 14px; padding:12px; border:1px solid #c8dbe8; border-radius:12px; background:#edf5fa; color:#214760; }
  #clock-status[data-result="success"]:not(:empty) { background:#e9f6ed; color:#17452a; border:1px solid #8fbea1; font-weight:700; }
  #clock-status[data-result="error"]:not(:empty) { background:#fff0ed; color:#792924; border:2px solid #c65a50; font-weight:700; }
  #clock-appreciation:not([hidden]) { padding: .85rem 1rem; border-radius: 14px; background: #fff5df; color: #374d36; }
  #clock-appreciation p { margin: 0; }
  #clock-appreciation p + p { margin-top: .6rem; }
  #clock-appreciation .occasion { font-weight: 650; }
  form label { display: block; margin: 10px 0; }
  form input:not([type="checkbox"]), form select, section > label select { display: block; width: 100%; min-width: 0; min-height: 44px;
    padding: 7px 10px; border: 1px solid #a8bca1; border-radius: 11px; background: #fcfef9; color: inherit; font: inherit; }
  output { display: block; font-size: .88rem; color: #516450; }
  .field-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(190px, 100%), 1fr)); gap: 0 14px; }
  @media (min-width: 720px) {
    #hr-links { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px 20px; }
    #hr-links[hidden] { display: none; }
    #sign-in, #renew-session, form > button { width: auto; min-width: 190px; }
  }
  .menu-back { width: auto; margin-top: 12px; }
  .calendar-scroll { overflow-x: auto; }
  .attendance-calendar { width: 100%; min-width: 310px; border-spacing: 3px; table-layout: fixed; }
  .attendance-calendar th { font-size: .75rem; }
  .attendance-calendar td { padding: 0; vertical-align: top; }
  .attendance-calendar button { min-height: 44px; padding: 4px; font-size: .85rem; }
  .attendance-calendar small { display: block; font-size: .68rem; }
  .attendance-person { margin: 1rem 0; padding: .7rem; border: 1px solid #dbe8df; border-radius: 14px; }
  .attendance-person > summary { cursor: pointer; padding: .35rem 0 .65rem; }
  .attendance-person > summary > small { display: block; margin: .2rem 0 0 1rem; }
  .attendance-person .attendance-calendar { min-width: 360px; }
  .attendance-person .attendance-calendar button { min-height: 5.6rem; height: 100%; text-align: start; font-size: .78rem; }
  .attendance-person .attendance-calendar button[data-state="present"] { background: #e5f5eb; color: #173c28; }
  .attendance-person .attendance-calendar button[data-state="missing"] { background: #fff0ef; color: #703436; }
  .attendance-person .attendance-calendar button[data-state="leave"] { background: #eaf1fc; color: #234568; }
  .attendance-person .attendance-calendar button[data-today] { outline: 2px solid #337b57; }
  .attendance-summary-cards { display: grid; grid-template-columns: repeat(4,minmax(0,1fr)); gap: .4rem; margin: .45rem 0; }
  .attendance-summary-cards div { padding: .5rem .25rem; text-align: center; background: #f2f7f1; border-radius: .6rem; overflow-wrap: anywhere; }
  .attendance-summary-cards div:nth-child(1) { background: #fff4db; }
  .attendance-summary-cards div:nth-child(3) { background: #fceeed; }
  .attendance-summary-cards div:nth-child(4) { background: #edf3ff; }
  .attendance-summary-cards small { display: block; }
  #checkout-review article dl { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1.4fr); gap: .6rem; }
  #checkout-review article dd { margin: 0; overflow-wrap: anywhere; }
  #checkout-demo summary { cursor: pointer; padding: .65rem 0; }
  .staff-filters { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(9rem,100%),1fr)); gap:.65rem; }
  .staff-filters label { min-width: 0; margin: 0; }
  .staff-filters input, .staff-filters select { display:block; width:100%; min-width:0; min-height:44px; padding:7px 10px;
    border:1px solid #b9cfbf; border-radius:11px; background:#fff; color:inherit; font:inherit; }
  #attendance-calendar-form > label, #attendance-adjustment-form > label, #staff-advances-form > label { min-width:0; }
  #attendance-calendar-form select, #attendance-adjustment-form select { max-width:100%; }
  #staff-search-filter { grid-column: 1 / -1; }
  #staff-list { list-style: none; padding: 0; margin: 0; min-width: 0; }
  #company-notice-list { display:grid; gap:1rem; }
  .company-notice { border:1px solid #d9e3d8; border-radius:1rem; background:#fff; overflow:hidden; }
  .company-notice > summary { padding:1rem; font-weight:700; color:#164738; background:#eef7ee; cursor:pointer; }
  .company-notice-body { padding:1rem; display:grid; gap:.8rem; }
  .company-notice-body p { margin:0; line-height:1.6; }
  .notice-dates { list-style:none; margin:0; padding:0; }
  .notice-dates li { display:grid; grid-template-columns:minmax(7.5rem, 28%) 1fr; gap:.75rem; padding:.7rem .15rem; border-bottom:1px solid #e8eee7; align-items:start; }
  .notice-dates time { color:#194c3b; font-weight:700; }
  .notice-topic { padding:.75rem .85rem; border:1px solid #e6ede4; border-radius:.7rem; background:#f9fbf8; }
  .notice-topic h3 { font-size:1rem; margin:0 0 .35rem; }
  .staff-directory-layout { display:grid; grid-template-columns:minmax(155px, 23%) minmax(0,1fr); gap: 1rem; align-items:start; }
  #staff-branch-nav { position:sticky; top:12px; max-height:75vh; overflow:auto; display:grid; gap:.25rem; padding:.35rem; }
  #staff-branch-nav button { min-height:38px; padding:.35rem .5rem; text-align:left; color:#234636; background:#f1f5e9; font-size:.86rem; }
  #staff-branch-nav button[aria-pressed="true"] { color:white; background:#2c623b; }
  @media(max-width:620px) { .staff-directory-layout { grid-template-columns:minmax(0,1fr); gap:.3rem; }
    #staff-branch-nav { position:static; max-height:none; display:flex; overflow-x:auto; }
    #staff-branch-nav button { width:auto; white-space:nowrap; flex:none; } }

  .staff-branch { --branch-bg: #edf1ff; --branch-border: #aab8e3; background: var(--branch-bg);
    border: 1px solid var(--branch-border); border-radius: 20px; padding: .8rem; margin: .9rem 0; }
  .staff-branch[data-brand="pikmee"] { --branch-bg: #fff1d7; --branch-border: #e6bb75; }
  .staff-branch[data-brand="cado"] { --branch-bg: #e8f4e9; --branch-border: #a4c9a6; }
  .staff-branch[data-brand="pikmee"]:nth-child(even) { --branch-bg: #fff6e6; }
  .staff-branch[data-brand="cado"]:nth-child(even) { --branch-bg: #f0f8ee; }
  .staff-branch > h3 { margin: .15rem .2rem .6rem; display: flex; align-items: center; justify-content: space-between; gap: .5rem; font-size: 1rem; }
  .staff-branch > h3 small { font-weight: 600; border-radius: 1rem; padding: .18rem .55rem; background: #fff; white-space: nowrap; }
  .staff-branch ul { margin: 0; padding: 0; list-style: none; }
  .staff-branch ul > li { margin-top: .4rem; background: #fff; border-radius: 13px; overflow: hidden; }
  .staff-branch ul > li > details[open] > summary { background: var(--branch-bg); }
  .staff-management { margin: .75rem 0; padding: .8rem; background: #f5f7f4; border-radius: 12px; }
  .staff-management form { display: grid; gap: .6rem; }
  .staff-management button { justify-self: start; }
  .staff-management h3, .staff-archive h3 { margin: .55rem 0; }
  .staff-archive section { border-top: 1px solid #e5e6de; padding: .6rem 0; }
  .advance-person { display:grid; grid-template-columns:minmax(0, 1fr) 7rem; gap:.7rem; align-items:center;
    border-bottom:1px solid #e2e7de; padding:.35rem 0; overflow-wrap:anywhere; }
  .advance-person input[type="number"] { min-width:0; width:100%; }
  .advance-amount-preset + input:not([hidden]) { margin-top:6px; }
  .advance-person input[type="checkbox"] { width:1.2rem; height:1.2rem; accent-color:#356e51; }
  #advance-draft-totals { padding:14px; background:#edf6e9; border-radius:14px; font-weight:700; }
  .admin-table-scroll { overflow-x: auto; margin: .65rem 0; }
  .admin-table { width: 100%; min-width: 22rem; border-collapse: collapse; font-size: .86rem; }
  .admin-table th, .admin-table td { padding: .4rem; text-align: start; border-bottom: 1px solid #dce6df; }
  .admin-table thead th { background: #edf4ee; white-space: nowrap; }
  .admin-table input, .admin-table select { margin: 0; min-width: 4rem; }
  .admin-table input[type="checkbox"] { width: auto; min-width: 0; }
  #shift-copy-controls { padding:14px; gap:10px; align-items:end; border:1px solid #dcece3; border-radius:18px; background:#f1f8f4; }
  #shift-copy-controls label { margin:0; min-width:0; color:#254939; font-weight:650; }
  #shift-copy-from { appearance:none; width:100%; min-width:0; min-height:46px; margin:5px 0 0; padding:9px 34px 9px 12px; border:1px solid #c3d9cd; border-radius:13px; background:#fff; color:#234536; font:inherit; font-weight:400; }
  .shift-copy-select { position:relative; display:block; }
  .shift-copy-select::after { content:''; position:absolute; right:15px; top:calc(50% - 2px); width:7px; height:7px; border:solid #3e6b58; border-width:0 2px 2px 0; transform:rotate(45deg); pointer-events:none; }
  #shift-copy-apply { min-height:46px; border-radius:13px; margin:0; }
  @media (max-width:540px) { #shift-copy-controls { grid-template-columns:1fr; } }
  .shift-calendar { display:grid; grid-template-columns:repeat(7,minmax(0,1fr)); gap:4px; margin:14px 0; }
  .shift-calendar > span { text-align:center; font-size:.78rem; }
  .shift-date { min-width:0; min-height:66px; padding:5px 1px; color:#254939; border-color:#d8e9e1; background:#edf7f2; font-size:.8rem; }
  .shift-date small { display:block; font-weight:400; font-size:.7rem; }
  .shift-date[data-weekend] { background:#eaf2fc; border-color:#cbdbef; }
  .shift-date[data-holiday] { background:#fce5ee; border-color:#efc2d4; }
  .shift-date[data-off]:not([data-holiday]) { background:#eeedf7; border-color:#d8d3ea; }
  .shift-date[aria-pressed="true"] { outline:2px solid #368269; outline-offset:-2px; }
  .shift-date[data-changed] { box-shadow:inset 0 -4px #72a879; }
  .shift-date[data-warning] { background:#fff0d5; border-color:#d79943; color:#683d10; }
  .shift-date[data-warning] .shift-date-warning { font-weight:700; font-size:.65rem; line-height:1.25; }
  .shift-day-editor { grid-column:1 / -1; background:#f5f9f6; border:1px solid #d8e9e1; border-radius:16px; padding:14px; margin:4px 0; }
  .shift-day-editor h3 { margin:0 0 6px; }
  .shift-legend { display:flex; flex-wrap:wrap; gap:6px 12px; padding:0; margin:12px 0 0; list-style:none; font-size:.8rem; }
  .shift-legend li { display:flex; align-items:center; gap:5px; }
  .shift-legend i { width:14px; height:14px; border:1px solid; border-radius:4px; }
  .shift-legend [data-key="off"] i { background:#eeedf7; border-color:#d8d3ea; }
  .shift-legend [data-key="holiday"] i { background:#fce5ee; border-color:#efc2d4; }
  .shift-legend [data-key="warning"] i { background:#fff0d5; border-color:#d79943; }
  .shift-legend [data-key="weekend"] i { background:#eaf2fc; border-color:#cbdbef; }
  .shift-duration { margin:8px 0 0; padding:8px 10px; border-radius:10px; background:#e8f4eb; color:#274a34; }
  .shift-duration[data-warning] { background:#fff0d5; color:#734508; }
  .shift-date small { overflow-wrap:anywhere; }
  .leave-review-details { margin: .4rem 0; }
  .leave-review-details p { margin: .35rem 0; }
  .staff-summary { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center;
    gap: .75rem; min-height: 44px; padding: .75rem .9rem; cursor: pointer; list-style: none; }
  .staff-summary::-webkit-details-marker { display: none; }
  .staff-summary::after { content: ''; width: .48rem; height: .48rem; margin-inline-end: .2rem;
    border: solid #476454; border-width: 0 2px 2px 0; transform: rotate(45deg); }
  details[open] > .staff-summary::after { transform: rotate(225deg); }
  .staff-summary:focus-visible { outline: 2px solid #315c48; outline-offset: -3px; }
  .staff-name { display: block; line-height: 1.45; overflow-wrap: anywhere; }
  .staff-meta { display: flex; align-items: center; flex-wrap: wrap; gap: .3rem .55rem; margin-top: .22rem;
    color: #4f6657; font-size: .8rem; line-height: 1.45; }
  .staff-code { color: #43594e; font-weight: 650; overflow-wrap: anywhere; }
  .staff-state { display: inline-block; padding: .1rem .5rem; border-radius: 999px; background: #e2f1de;
    color: #24532c; white-space: nowrap; }
  .staff-state[data-inactive] { background: #f0eeea; color: #514b40; }
  .staff-state[data-transfer] { background: #e9effc; color: #334b82; }
  .staff-profile { padding: .2rem .8rem .8rem; }
  .staff-profile .staff-fields, .profile-table { margin: .55rem 0; border: 1px solid #e0e7e0; border-radius: 10px; overflow: hidden; }
  .staff-profile .staff-field, .profile-table .staff-field { display: grid; grid-template-columns: minmax(0, clamp(5.5rem, 34%, 10rem)) minmax(0, 1fr);
    gap: .65rem; align-items: start; padding: .48rem .65rem; background: #fff; }
  .staff-profile .staff-field:nth-child(odd), .profile-table .staff-field:nth-child(odd) { background: #f7faf7; }
  .staff-profile .staff-field + .staff-field, .profile-table .staff-field + .staff-field { border-top: 1px solid #e0e7e0; }
  .staff-profile .staff-field dt, .profile-table .staff-field dt { font-size: .85rem; font-weight: 700; color: #3d5748; overflow-wrap: anywhere; }
  .staff-profile .staff-field dd, .profile-table .staff-field dd { margin: 0; line-height: 1.55; overflow-wrap: anywhere; }
  @media (max-width: 380px) {
    .staff-branch, .staff-profile { padding-inline: .5rem; }
    .staff-profile .staff-field { gap: .45rem; padding-inline: .5rem; }
  }
  .attendance-photo-card { margin: .75rem 0; padding: .85rem; border: 1px solid #e8dfcb; border-radius: 12px; background: #fcf8ed; }
  .attendance-photo-card h3, .attendance-photo-card p { margin: 0 0 .45rem; }
  .attendance-photo-card img { display: block; width: min(100%, 320px); height: auto; margin-top: .6rem; border-radius: 10px; }
  .legacy-attendance { padding: .65rem .8rem .8rem; }
  .legacy-attendance table { width: 100%; border-collapse: collapse; font-size: .875rem; }
  .legacy-attendance th, .legacy-attendance td { padding: .5rem .3rem; text-align: start; border-bottom: 1px solid #e5e6de; vertical-align: top; }
  .legacy-attendance td:first-child { min-width: 8rem; }
  .legacy-attendance a { overflow-wrap: normal; white-space: nowrap; }
  .legacy-attendance label { max-width: 24rem; }
  #capture { width: min(100% - 24px, 460px); border: 0; border-radius: 20px; padding: 18px; }
  #capture::backdrop { background: #15281bc0; }
  .selfie-privacy { border:1px solid #d7e8de; border-radius:12px; padding:.65rem .8rem; background:#eef7f1; color:#234b3a; font-size:.875rem; }
  .selfie-privacy p { margin:.25rem 0 0; }
  #selfie-preview { display: block; width: 100%; aspect-ratio: 4 / 3; object-fit: contain; background: #14231a; border-radius: 14px; transform: scaleX(-1); margin: 10px 0; }
  #renew-session { margin-top: 10px; }
  #status:not(:empty) { margin-top: 12px; padding: 12px 14px; border-radius: 14px; background: #eef6e8; overflow-wrap: anywhere; }
  #registration label { display: block; margin: 12px 0; }
  #registration input:not([type="checkbox"]), #registration select { display: block; min-height: 44px; width: 100%; padding: 8px; border: 1px solid #9caf99; border-radius: 10px; font: inherit; }
  #registration input[type="checkbox"] { min-height: auto; }
  #pair input { display: block; width: 100%; margin: 6px 0 10px; border: 1px solid #9caf99; padding: 8px 10px; }
</style>
</head>
<body>
<main>
  <div class="brand">
    <span class="brand-mark" aria-hidden="true">🍊</span>
    <strong>HR for All</strong>
    <select id="welcome-language" aria-label="Language / ภาษา">
      <option value="th" lang="th">ไทย</option>
      <option value="en" lang="en">English</option>
      <option value="lo" lang="lo">ລາວ</option>
      <option value="my" lang="my">မြန်မာ</option>
    </select>
  </div>
  <header class="hero" id="welcome">
    <div>
      <h1 id="greeting">สวัสดีทีมของเรา ☀️</h1>
      <p id="welcome-note">ขอให้วันนี้เป็นวันที่ดีนะ ค่อย ๆ ทำทีละอย่าง เราเป็นกำลังใจให้ 🌿</p>
    </div>
    <span class="fruit" aria-hidden="true">🍓</span>
  </header>
  <section class="card" id="account-status" aria-label="บัญชีและสถานะ">
    <button id="sign-in" type="button">เข้าสู่ระบบด้วย LINE</button>
    <p id="status" role="status"></p>
    <button id="renew-session" type="button" hidden>เข้าสู่ระบบ LINE ใหม่</button>
  </section>
  <section class="card" id="test-attendance" hidden>
    <div class="fruit-header">
      <h2>ลงเวลาเข้า–ออก</h2><span class="fruit" aria-hidden="true">🍊</span>
    </div>
    <p class="hint" id="clock-site-hint">ก่อนกดลงเวลา ให้เปิดตำแหน่งและเตรียมถ่ายเซลฟี่ทั้งตอนเข้าและออก</p>
    <div class="hint" id="office-workday" hidden></div>
    <p class="hint" id="latest-attendance" hidden></p>
    <div class="actions clock-actions">
      <button type="button" data-test-action="CHECK_IN">เช็กอิน</button>
      <button type="button" class="checkout" data-test-action="CHECK_OUT">เช็กเอาต์</button>
    </div>
    <div aria-live="polite" aria-atomic="true">
      <p id="clock-status"></p>
      <div id="clock-appreciation" hidden></div>
    </div>
    <section id="office-break" class="card" hidden>
      <h3>เวลาพักออฟฟิศ</h3>
      <p id="office-break-timer" class="hint"></p>
      <button id="office-break-toggle" class="checkout" type="button">เริ่มพัก</button>
      <p id="office-break-status" role="status"></p>
    </section>
    <p class="hint clock-note">ระบบบันทึกเวลาเข้า–ออกตามเวลามาตรฐานประเทศไทย (UTC+7) จากเซิร์ฟเวอร์ การตั้งเวลาบนมือถือไม่มีผลต่อเวลาที่บันทึก</p>
    <div id="checkout-reminder" hidden>
      <p>เช็กอินมาอย่างน้อย 11 ชั่วโมงแล้ว ยังทำงานอยู่หรือลืมเช็กเอาต์?</p>
      <button class="checkout" id="still-working" type="button">ยังทำงานอยู่</button>
      <p class="hint">ถ้าออกจากสาขาแล้ว ให้แจ้งหัวหน้าพร้อมเวลาออกจริง</p>
    </div>
    <dialog id="missed-checkout-dialog" aria-label="ลืมเช็กเอาต์"></dialog>
    <form id="manual-checkout">
      <h3>ลืมเช็กเอาต์</h3>
      <p id="missed-checkout-date" class="hint"></p>
      <p id="manual-checkout-status" role="status"></p>
      <label>วันและเวลาออกจริง (เวลาไทย) <input type="datetime-local" name="time" required><output></output></label>
      <label>เหตุผล <input name="reason" maxlength="500" required></label>
      <button type="submit">ส่งให้หัวหน้าตรวจ</button>
    </form>
    <nav id="manager-personal-links" class="actions" aria-label="เมนูส่วนตัว" hidden>
      <button type="button" id="manager-history">ข้อมูลของฉัน</button>
      <button type="button" id="manager-admin" hidden>HR Admin Center</button>
    </nav>
  </section>
  <section class="card" id="owner-view-switcher" hidden>
    <label>มุมมองที่ต้องการตรวจ <select id="owner-view-select">
      <option value="owner">เจ้าของ</option>
      <option value="office">หัวหน้า ออฟฟิศ</option>
      <option value="staff-office">พนักงาน ออฟฟิศ</option>
      <option value="retail">หัวหน้า หน้าร้าน</option>
      <option value="staff-retail">พนักงาน หน้าร้าน</option>
    </select></label>
    <p id="owner-view-hint" class="hint" hidden>ตัวอย่างหน้าตาและเมนูตามบทบาท หน้านี้ไม่โหลดข้อมูลพนักงานจริง</p>
  </section>
  <section id="owner-view-preview" hidden></section>
  <nav class="card" id="hr-menu" aria-label="เมนู HR" hidden>
    <h2 id="hr-menu-title"></h2>
    <p class="hint" id="hr-menu-scope" hidden></p>
    <div id="hr-links"></div>
    <button id="hr-menu-back" class="checkout menu-back" type="button" hidden>กลับหน้า Admin Center</button>
    <button id="manager-personal" class="checkout menu-back" type="button" hidden>กลับหน้าลงเวลาของฉัน</button>
  </nav>
  <form class="card" id="registration" hidden>
    <div class="fruit-header">
      <h2 data-registration-text="title">สมัครพนักงานใหม่</h2><span class="fruit" aria-hidden="true">🍊🍃</span>
    </div>
    ${registrationPreview ? '<p class="hint">ตัวอย่างฟอร์ม · ข้อมูลที่กรอกจะไม่ถูกส่ง</p>' : ''}
    <label><span data-registration-text="nationality">สัญชาติ</span> <select name="nationality" required><option data-registration-text="pickNationality" value="">เลือกสัญชาติ</option>
      <option value="thai">ไทย</option><option value="lao">ລາວ · ลาว</option><option value="myanmar">မြန်မာ · พม่า</option>
    </select></label>
    <label id="registration-language" hidden><span data-registration-text="language">ภาษาของแบบฟอร์ม</span> <select name="formLanguage"></select></label>
    <label><span data-registration-text="branch">สังกัด</span> <select name="option" required></select></label>
    <p class="hint" data-registration-text="nameHint">กรอกชื่อ นามสกุล และชื่อเล่นเป็นภาษาไทย</p>
    <label><span data-registration-text="first">ชื่อ</span> <input name="firstName" autocomplete="given-name" maxlength="100" required></label>
    <label><span data-registration-text="last">นามสกุล</span> <input name="lastName" autocomplete="family-name" maxlength="100" required></label>
    <label><span data-registration-text="nick">ชื่อเล่น</span> <input name="nickname" autocomplete="nickname" maxlength="100" required></label>
    <label><span data-registration-text="gender">เพศ</span> <select name="gender"><option data-registration-text="pickGender" value="">เลือกเพศ</option><option data-registration-text="man" value="man">ชาย</option><option data-registration-text="woman" value="woman">หญิง</option><option data-registration-text="lgbtq" value="another">LGBTQ</option></select></label>
    <fieldset class="registration-address">
      <legend data-registration-text="birth">วันเดือนปีเกิด</legend>
      <div class="registration-birthday">
        <label><span data-birthday-text="day">วัน</span><select name="birthDay" autocomplete="bday-day">
          <option value="">—</option>${Array.from({length:31},(_,index)=>'<option>'+ (index+1) +'</option>').join('')}
        </select></label>
        <label><span data-birthday-text="month">เดือน</span><select name="birthMonth" autocomplete="bday-month"></select></label>
        <label><span data-birthday-text="year">ปี (ค.ศ.)</span><input name="birthYear" inputmode="numeric" maxlength="4" autocomplete="bday-year"></label>
      </div>
    </fieldset>
    <label><span data-registration-text="mobile">เบอร์มือถือ</span> <input name="mobile" type="tel" autocomplete="tel" maxlength="24" required></label>
    <fieldset class="registration-address">
      <legend data-registration-text="address">ที่อยู่ที่ติดต่อได้</legend>
      <p class="hint" data-registration-address-hint>กรอกเฉพาะช่องที่มีในที่อยู่ของคุณ</p>
      <div class="field-grid">
        ${registrationAddressFields.map(({key,limit,labels}) =>
          '<label><span data-registration-address="' + key + '">' + labels.th + '</span><input name="address_' + key +
          '" maxlength="' + limit + '"' + (key === 'postal' ? ' inputmode="numeric" autocomplete="postal-code" pattern="[0-9]{5}"' : '') + '></label>').join('')}
      </div>
    </fieldset>
    <label><span data-registration-text="document">ประเภทเอกสาร</span> <select name="documentType" required><option data-registration-text="pickDocument" value="">เลือกประเภท</option><option data-registration-text="idCard" value="id_card">บัตรประชาชน</option><option data-registration-text="passport" value="passport">หนังสือเดินทาง</option></select></label>
    <label><span data-registration-text="attachment">แนบเอกสาร</span> <input name="document" type="file" accept="image/jpeg,image/png,application/pdf" required></label>
    <p class="hint" data-registration-text="fileHint">รองรับ JPG, PNG และ PDF ขนาดไม่เกิน 750 KB</p>
    <button type="submit" data-registration-text="submit">ส่งใบสมัคร</button>
    <p id="registration-preview-result" role="status"></p>
  </form>
  <form class="card" id="pair" hidden>
    <label>รหัสเชื่อมบัญชี <input name="code" autocomplete="off" required maxlength="32"></label>
    <button type="submit">ผูกบัญชี</button>
  </form>
  <section class="card" id="company-notices" hidden>
    <h2>ประกาศบริษัท</h2>
    <p>ฉบับร่างสำหรับเจ้าของและหัวหน้าตรวจทาน</p>
    <div id="company-notice-list" aria-live="polite"></div>
  </section>
  <section class="card" id="staff-directory" hidden>
    <h2>👥 รายชื่อพนักงาน</h2>
    <div class="staff-filters" id="staff-filters" hidden>
    <label id="staff-search-filter">ค้นหาพนักงาน <input id="staff-search" type="search" placeholder="ชื่อ ชื่อเล่น หรือรหัสพนักงาน"></label>
    <label id="staff-source-filter" hidden>แหล่งรายชื่อ <select id="staff-source">
      <option value="legacy">รายชื่อเดิม</option>
      <option value="staging">บัญชี HR for All</option>
    </select></label>
    <select id="staff-branch" hidden aria-label="ตัวกรองสาขา"></select>
    <label>สถานะ <select id="staff-active">
      <option value="">ทุกสถานะ</option><option value="1">ใช้งาน</option><option value="0">ปิดใช้งาน / ลาออก</option>
    </select></label>
    </div>
    <p id="staff-status" role="status"></p>
    <button id="load-staff" type="button" hidden>ลองโหลดรายชื่ออีกครั้ง</button>
    <div class="staff-directory-layout"><nav id="staff-branch-nav" aria-label="เลือกสาขา" hidden></nav><ul id="staff-list"></ul></div>
  </section>
  <section class="card" id="legacy-roster-preview" hidden>
    <h2>ตรวจรายชื่อพนักงานชุดเดิม</h2>
    <label>สาขา <select id="legacy-roster-branch"></select></label>
    <p id="legacy-roster-status" role="status"></p>
    <ul id="legacy-roster-list"></ul>
  </section>
  <section class="card" id="application-review" hidden>
    <h2>ใบสมัครพนักงาน</h2>
    <div id="application-list"></div>
  </section>
  <section class="card" id="checkout-review" hidden>
    <h2>คำขอแก้เวลาเข้า–ออกงาน</h2>
    <p id="attendance-adjustment-unavailable" hidden>ยังส่งคำขอย้อนหลังไม่ได้ ระบบกำลังเตรียมฐานข้อมูลสำหรับบันทึกคำขอ</p>
    <details id="attendance-adjustment-form-panel">
      <summary>เพิ่มคำขอเวลาเข้า–ออกย้อนหลัง</summary>
      <form id="attendance-adjustment-form">
        <label id="attendance-adjustment-target" hidden>พนักงาน <select name="employee"></select></label>
        <label>วันทำงาน <input name="workDate" type="date" required><output></output></label>
        <label>เวลาเข้าที่ขอเพิ่มหรือแก้ <input name="checkIn" type="datetime-local"><output></output></label>
        <label>เวลาออกที่ขอเพิ่มหรือแก้ <input name="checkOut" type="datetime-local"><output></output></label>
        <p class="hint">กรอกเฉพาะเวลาที่ต้องการแก้ หากออกหลังเที่ยงคืน เลือกวันที่ออกจริง</p>
        <label>เหตุผล <textarea name="reason" maxlength="500" required></textarea></label>
        <button type="submit">ส่งคำขอ</button>
        <p id="attendance-adjustment-status" role="status"></p>
      </form>
    </details>
    <p id="checkout-review-status" role="status"></p>
    <div id="review-list"></div>
    <details class="company-notice"><summary>ประวัติคำขอ</summary><div id="checkout-history-list" class="company-notice-body"></div></details>
  </section>
  <div id="my-profile" hidden>
  <section class="card profile-intro">
    <button id="profile-back" class="checkout" type="button">กลับหน้าลงเวลา</button>
    <div class="profile-topline"><div><h2>ข้อมูลของฉัน</h2><p>🎄 เก็บข้อมูลของเราให้เป็นปัจจุบัน</p>
      ${profilePreview ? '<p class="hint">ตัวอย่างหน้าพนักงาน · ข้อมูลสมมติทั้งหมด</p>' : ''}
    </div><span class="fruit" aria-hidden="true">🍓❄️</span></div>
    <div id="profile-summary"></div>
    <button id="profile-edit" type="button" hidden>ขอแก้ไขข้อมูล</button>
    <form id="profile-form" hidden>
      <div class="field-grid">
        <label>ชื่อ <input name="first_name" required maxlength="120"></label>
        <label>นามสกุล <input name="last_name" required maxlength="120"></label>
        <label>ชื่อเล่น <input name="nickname" maxlength="120"></label>
        <label>วันเกิด <input name="birth_date" type="date"><output></output></label>
        <label hidden>เพศ <select name="gender"><option value="">ไม่ระบุ</option>
          <option value="woman">หญิง</option><option value="man">ชาย</option><option value="another">เพศอื่น / นอนไบนารี</option>
        </select></label>
        <label class="inline-check" hidden><input name="birthday_greeting" type="checkbox"> รับคำอวยพรวันเกิด</label>
        <label>เอกสารประจำตัว <select name="identity_type">
          <option value="">เลือกประเภท</option><option value="national_id">บัตรประชาชน</option><option value="passport">หนังสือเดินทาง</option>
        </select></label>
        <label>เลขเอกสาร <input name="identity_number" maxlength="120" autocomplete="off"></label>
        <label>ธนาคาร <input name="bank_name" maxlength="120"></label>
        <label>เลขบัญชี <input name="bank_account_no" maxlength="120" autocomplete="off"></label>
      </div>
      <label>ที่อยู่ตามทะเบียนบ้าน <textarea name="registered_address" maxlength="500"></textarea></label>
      <label class="inline-check"><input name="same_address" type="checkbox"> ใช้ที่อยู่ตามทะเบียนบ้านเป็นที่อยู่ติดต่อ</label>
      <label id="profile-current-address">ที่อยู่ที่ติดต่อได้ <textarea name="current_address" maxlength="500"></textarea></label>
      <button type="submit">ส่งให้เจ้าของอนุมัติ</button>
    </form>
    <p id="profile-status" role="status"></p>
  </section>
  <section class="card" id="my-lateness">
    <h2>⏱️ การมาสายปีนี้</h2>
    <div id="lateness-summary"></div>
  </section>
  <section class="card" id="attendance-history">
    <h2>🕒 ประวัติลงเวลาตามรอบ</h2>
    <form id="history-form">
      <label>เลือกวันที่ในรอบที่ต้องการดู <input type="date" name="date"><output></output></label>
      <button type="submit">ดูรายการ</button>
    </form>
    <p id="history-status" role="status"></p>
    <ul id="history-events"></ul>
  </section>
  <section class="card" id="my-schedule">
    <h2>🗓️ ตารางงานของฉัน</h2>
    <form id="my-schedule-form">
      <label>รอบตารางงาน <select name="month"><option value="">รอบปัจจุบัน</option></select></label>
      <button type="submit">ดูรอบนี้</button>
    </form>
    <p id="my-schedule-period"></p>
    <p id="my-schedule-status" role="status"></p>
    <div class="calendar-scroll" id="my-schedule-days"></div>
    <p id="my-schedule-day" aria-live="polite"></p>
  </section>
  <section class="card" id="my-leave">
    <h2>🌿 การลาและสิทธิ์คงเหลือ</h2>
    <p id="leave-balances"></p>
    <form id="leave-form">
      <div class="field-grid">
        <label>ประเภท <select name="type"><option value="SICK">ลาป่วย</option><option value="VACATION">ลาพักร้อน</option><option value="OTHER">อื่น ๆ</option></select></label>
        <label>วันเริ่ม <input type="date" name="start" required><output></output></label>
        <label>วันสิ้นสุด <input type="date" name="end" required><output></output></label>
      </div>
      <label>เหตุผล (เว้นว่างได้สำหรับลาพักร้อน) <input name="reason" maxlength="500"></label>
      <button type="submit">ส่งคำขอ</button>
    </form>
    <p id="leave-status" role="status"></p>
    <h3>ประวัติคำขอ</h3>
    <div id="leave-history"></div>
  </section>
  </div>
  <section class="card" id="profile-review" hidden>
    <h2>อนุมัติแก้ไขข้อมูลพนักงาน</h2>
    <p id="profile-review-status" role="status"></p>
    <div id="profile-review-list"></div>
  </section>
  <section class="card" id="leave-review" hidden>
    <h2>อนุมัติใบลา</h2>

    <p id="leave-review-status" role="status"></p>

    <div id="leave-queue"></div>
  </section>
  <section class="card" id="shift-admin" hidden>
    <h2>จัดตารางงานตามงวด</h2>
    <form id="shift-admin-form">
      <div class="field-grid">
        <label>สาขา <select name="shiftBranch" required></select></label>
        <label>พนักงาน <select name="employeeCode" required></select></label>
        <label>เดือนปิดรอบ <input name="month" type="month" required></label>
      </div>
      <button type="submit">เปิดตาราง</button>
    </form>
    <div id="shift-month-editor" hidden>
      <p id="shift-period-label"></p>
      <div class="field-grid" id="shift-copy-controls">
        <label>คัดลอกกะ <span class="shift-copy-select"><select id="shift-copy-from"></select></span></label>
        <button id="shift-copy-apply" type="button">ใช้กับวันที่ติ๊กไว้</button>
      </div>
      <ul class="shift-legend" aria-label="ความหมายสีในปฏิทิน">
        <li data-key="off"><i aria-hidden="true"></i>วันหยุด</li>
        <li data-key="holiday"><i aria-hidden="true"></i>นักขัตฤกษ์</li>
        <li data-key="warning"><i aria-hidden="true"></i>เตือนเวลางาน</li>
        <li data-key="weekend"><i aria-hidden="true"></i>เสาร์–อาทิตย์</li>
      </ul>
      <div id="shift-month-rows" class="shift-calendar"></div>
      <section id="shift-day-editor" class="shift-day-editor" hidden></section>
      <button id="shift-save-month" type="button" disabled>บันทึกและประกาศ</button>
    </div>
    <p id="shift-admin-status" role="status"></p>
  </section>
  <section class="card" id="staff-expenses" hidden>
    <h2>ค่าใช้จ่ายพนักงาน</h2>
    <form id="staff-expenses-form">
      <div class="field-grid">
        <label>กลุ่ม <select name="group" required></select></label>
        <label>สาขา <select name="branch" required></select></label>
        <label>พนักงาน <select name="employee" required></select></label>
        <label>รายการหัก <select name="category" required><option value="">เลือกรายการ</option>
          <option value="medical">ค่าตรวจสุขภาพ</option><option value="uniform">ค่ายูนิฟอร์ม</option><option value="other">อื่น ๆ</option>
        </select></label>
        <label id="staff-expenses-note" hidden>ระบุรายการ <input name="note" maxlength="500"></label>
        <label>วันที่ซื้อหรือจ่าย <input name="date" type="date" required><output></output></label>
        <label>ยอด (บาท) <input name="amount" type="number" min="0.01" step="0.01" required></label>
      </div>
      <button type="submit">บันทึกรายการหัก</button>
    </form>
    <p id="expense-balance"></p>
    <p id="staff-expenses-status" role="status"></p>
  </section>
  <section class="card" id="staff-advances" hidden>
    <h2>เบิกเงินล่วงหน้า</h2>
    <form id="staff-advances-form">
      <label>เดือนที่เบิก (วันที่ 16 ของทุกเดือน) <input name="date" type="month" required></label>
      <label id="staff-finances-source" hidden>ชุดรายชื่อ <select name="source">
        <option value="legacy">รายชื่อเดิม</option><option value="staging">บัญชี HR for All</option></select></label>
      <div id="advance-period-totals"></div>
      <div id="advance-due"></div>
      <div id="advance-rows"></div>
      <p id="advance-draft-totals" role="status"></p>
      <button type="submit">บันทึกยอดเบิกพร้อมกัน</button>
    </form>
    <p id="staff-advances-status" role="status"></p>
  </section>
  <section class="card" id="team-attendance" hidden>
    <h2>ข้อมูลการเข้างาน</h2>
    <form id="attendance-calendar-form">
      <label id="attendance-source" hidden>ข้อมูลเวลา <select name="source">
        <option value="staging">รายการใน HR for All</option>
        <option value="legacy">ประวัติจากระบบเดิม</option>
      </select></label>
      <label id="attendance-group">กลุ่มพนักงาน <select name="group">
        <option value="office" hidden disabled>ออฟฟิศ</option>
        <option value="pikmee" selected>พิคมี</option>
        <option value="cado">คาโด้</option>
        <option value="retail-managers" hidden disabled>หน้าร้าน · หัวหน้า</option>
      </select></label>
      <label id="attendance-branch-field">สาขา <select name="branch"></select></label>
      <label>พนักงาน <select name="employee"><option value="">ทุกคน</option></select></label>
      <label id="attendance-month">เดือนปิดรอบ <input type="month" name="month"></label>
      <label id="attendance-legacy-period" hidden>เดือนปิดรอบ <select name="legacyMonth"></select></label>
      <button type="submit">ดูปฏิทินตามรอบ</button>
    </form>
    <p id="attendance-calendar-period"></p>
    <p id="attendance-calendar-status" role="status"></p>
    <div class="calendar-scroll" id="attendance-calendar"></div>
  </section>
  <section class="card" id="attendance-export" hidden>
    <h2>ส่งออกเวลาเข้า–ออก</h2>
    <p>หนึ่งไฟล์ต่อกลุ่ม แยกแท็บตามสาขาตามลำดับเดิม</p>
      <form id="attendance-export-form">
        <label id="attendance-export-source" hidden>ข้อมูลเวลา <select name="source">
          <option value="staging">รายการใน HR for All</option>
          <option value="legacy">ประวัติจากระบบเดิม</option>
        </select></label>
        <label>กลุ่มพนักงาน <select name="group">
          <option value="retail">พิคมี / คาโด้ (21–20)</option>
          <option value="office" hidden disabled>ออฟฟิศ (26–25)</option>
        </select></label>
        <label>เดือนที่ปิดรอบ <input name="month" type="month" required></label>
        <button type="submit">ดาวน์โหลด Excel (.xlsx)</button>
      </form>
      <p id="attendance-export-status" role="status"></p>
  </section>
  <section class="card" id="hr-detail" hidden>
    <h2 id="hr-detail-title"></h2>
    <p id="hr-detail-note"></p>
  </section>
  <dialog id="capture">
    <h2>ถ่ายเซลฟี่ด้วยกล้องหน้า</h2>
    <p>มองตรง เห็นตาทั้งสองข้าง และให้ใบหน้าอยู่ครบในภาพ</p>
    <aside class="selfie-privacy" aria-labelledby="selfie-privacy-title">
      <strong id="selfie-privacy-title">🔒 ความเป็นส่วนตัวของรูปถ่าย</strong>
      <p>บริษัทเก็บรูปเพื่อใช้เป็นหลักฐานตรวจสอบการลงเวลาเข้า–ออกงาน โดยจำกัดการเข้าถึงเฉพาะผู้มีสิทธิ์ตรวจสอบ สอบถามเรื่องข้อมูลส่วนบุคคลหรือขอใช้สิทธิได้กับฝ่าย HR</p>
    </aside>
    <video id="selfie-preview" autoplay playsinline muted></video>
    <p id="photo-status" role="status"></p>
    <div class="actions">
      <button id="take-selfie" type="button" disabled>ถ่ายรูป</button>
      <button id="cancel-selfie" class="checkout" type="button">ยกเลิก</button>
    </div>
  </dialog>
</main>
<script src="https://static.line-scdn.net/liff/edge/2/sdk.js"></script>
<script>
const button = document.getElementById('sign-in');
const status = document.getElementById('status');
const greeting = document.getElementById('greeting');
const welcomeNote = document.getElementById('welcome-note');
const languageSelect = document.getElementById('welcome-language');
const welcome = {
  th: {
    team: { general: 'สวัสดีทีมของเรา', office: 'สวัสดีทีมออฟฟิศ', retail: 'สวัสดีทีมหน้าร้าน' },
    messages: [
      'ขอให้วันนี้เป็นวันที่ดีนะ ค่อย ๆ ทำทีละอย่าง เราเป็นกำลังใจให้ 🌿',
      'เริ่มวันใหม่ด้วยรอยยิ้ม ขอให้วันนี้งานราบรื่นนะ 🌼',
      'ขอบคุณที่มาช่วยกันวันนี้ ขอให้มีเรื่องดี ๆ ระหว่างวันนะ 💚',
    ],
    checkAccount: 'เข้าสู่ระบบด้วย LINE', in: 'เช็กอิน', out: 'เช็กเอาต์',
  },
  en: {
    team: { general:'Hello, team', office:'Hello, office team', retail:'Hello, store team' },
    messages: ['Wishing you a good day. Take it one step at a time. We’re cheering you on 🌿',
      'Start the day with a smile. We hope work goes smoothly 🌼',
      'Thanks for being here today. We hope something good makes you smile 💚'],
    checkAccount:'Log in with LINE', in:'Check in', out:'Check out',
  },
  lo: {
    team: { general: 'ສະບາຍດີທີມຂອງເຮົາ', office: 'ສະບາຍດີທີມຫ້ອງການ', retail: 'ສະບາຍດີທີມໜ້າຮ້ານ' },
    messages: [
      'ຂໍໃຫ້ມື້ນີ້ເປັນມື້ທີ່ດີ ຄ່ອຍໆເຮັດເທື່ອລະຢ່າງ ເຮົາເປັນກຳລັງໃຈໃຫ້ 🌿',
      'ເລີ່ມມື້ໃໝ່ດ້ວຍຮອຍຍິ້ມ ຂໍໃຫ້ວຽກມື້ນີ້ລາບລື່ນ 🌼',
      'ຂອບໃຈທີ່ມາຊ່ວຍກັນມື້ນີ້ ຂໍໃຫ້ພົບເລື່ອງດີໆ ຕະຫຼອດມື້ 💚',
    ],
    checkAccount: 'ເຂົ້າລະບົບດ້ວຍ LINE', in: 'ລົງເວລາເຂົ້າ', out: 'ລົງເວລາອອກ',
  },
  my: {
    team: { general: 'အသင်းသားအားလုံး မင်္ဂလာပါ', office: 'ရုံးအဖွဲ့ မင်္ဂလာပါ', retail: 'ဆိုင်အဖွဲ့ မင်္ဂလာပါ' },
    messages: [
      'ဒီနေ့ ကောင်းမွန်တဲ့နေ့လေး ဖြစ်ပါစေ။ တစ်ခုပြီးတစ်ခု လုပ်သွားပါ။ အားပေးနေပါတယ် 🌿',
      'နေ့သစ်ကို အပြုံးနဲ့ စတင်လိုက်ပါ။ ဒီနေ့ အလုပ်အဆင်ပြေပါစေ 🌼',
      'ဒီနေ့ အတူတူ ကူညီလုပ်ကိုင်ပေးလို့ ကျေးဇူးတင်ပါတယ်။ ကောင်းတဲ့အရာလေးတွေ ကြုံတွေ့ပါစေ 💚',
    ],
    checkAccount: 'LINE ဖြင့် ဝင်ရန်', in: 'အလုပ်ဝင်ချိန်', out: 'အလုပ်ဆင်းချိန်',
  },
};
const extraWelcomeMessages = [
  ['ขอให้วันนี้เริ่มต้นอย่างสดใส ☀️','Here’s to a bright start today ☀️','ຂໍໃຫ້ມື້ນີ້ເລີ່ມຕົ້ນຢ່າງສົດໃສ ☀️','ဒီနေ့ကို လန်းဆန်းစွာ စတင်နိုင်ပါစေ ☀️'],
  ['ดีใจที่ได้เจอกันอีกนะ 🍊','It’s good to see you again 🍊','ດີໃຈທີ່ໄດ້ພົບກັນອີກ 🍊','ပြန်တွေ့ရတာ ဝမ်းသာပါတယ် 🍊'],
  ['ขอให้วันนี้มีเรื่องให้ยิ้ม 😊','Hope something makes you smile today 😊','ຂໍໃຫ້ມື້ນີ້ມີເລື່ອງໃຫ້ຍິ້ມ 😊','ဒီနေ့ ပြုံးရမယ့်အခိုက်အတန့် ရှိပါစေ 😊'],
  ['เริ่มจากเรื่องเล็ก ๆ ก็ได้ ขอให้วันนี้ราบรื่นนะ 🌱','A small start is enough. Hope today goes smoothly 🌱','ເລີ່ມຈາກເລື່ອງນ້ອຍໆກໍໄດ້ ຂໍໃຫ້ມື້ນີ້ລາບລື່ນ 🌱','သေးသေးလေးကနေ စလို့ရပါတယ်။ ဒီနေ့ အဆင်ပြေပါစေ 🌱'],
  ['ขอบคุณที่เอาใจใส่ในสิ่งที่ทำ 💚','Thank you for the care you put into your work 💚','ຂອບໃຈທີ່ໃສ່ໃຈໃນສິ່ງທີ່ເຮັດ 💚','အလုပ်ကို ဂရုစိုက်ပေးလို့ ကျေးဇူးတင်ပါတယ် 💚'],
  ['ขอให้เจอแต่คนใจดีวันนี้ 🌷','Hope you meet kind people today 🌷','ຂໍໃຫ້ມື້ນີ້ໄດ້ພົບຄົນໃຈດີ 🌷','ဒီနေ့ စိတ်ထားကောင်းသူတွေနဲ့ ဆုံပါစေ 🌷'],
  ['วันนี้ขอให้มีเวลาพักดื่มน้ำด้วยนะ 🍋','Hope you get a moment to pause and have some water 🍋','ຂໍໃຫ້ມີເວລາພັກດື່ມນ້ຳແນ່ເດີ 🍋','ဒီနေ့ ခဏနားပြီး ရေသောက်ဖို့ အချိန်ရပါစေ 🍋'],
  ['ถ้างานเยอะ เราค่อย ๆ ช่วยกันนะ 🤝','If it’s a busy day, we’ll help each other through it 🤝','ຖ້າວຽກຫຼາຍ ພວກເຮົາຄ່ອຍໆຊ່ວຍກັນເດີ 🤝','အလုပ်များရင် အချင်းချင်း ကူညီကြမယ်နော် 🤝'],
  ['ขอให้ได้กินมื้ออร่อย ๆ วันนี้ 🍓','Hope you get to enjoy a lovely meal today 🍓','ຂໍໃຫ້ມື້ນີ້ໄດ້ກິນອາຫານແຊບໆ 🍓','ဒီနေ့ အရသာရှိတဲ့ အစားအစာ စားရပါစေ 🍓'],
  ['ทำทีละเรื่องก็เดินหน้าได้แล้ว 🌿','One thing at a time is still progress 🌿','ເຮັດເທື່ອລະຢ່າງກໍກ້າວໜ້າໄດ້ 🌿','တစ်ခုပြီးတစ်ခု လုပ်တာလည်း ရှေ့ဆက်နေတာပါ 🌿'],
  ['ขอบคุณที่เป็นส่วนหนึ่งของทีมเรา 🍐','Thanks for being part of our team 🍐','ຂອບໃຈທີ່ເປັນສ່ວນໜຶ່ງຂອງທີມເຮົາ 🍐','ကျွန်ုပ်တို့အဖွဲ့မှာ ပါဝင်ပေးလို့ ကျေးဇူးတင်ပါတယ် 🍐'],
  ['ขอให้วันนี้มีเรื่องดี ๆ มาแบบไม่ทันตั้งตัว ✨','Hope a little good news surprises you today ✨','ຂໍໃຫ້ມື້ນີ້ມີຂ່າວດີມາແບບບໍ່ຄາດຄິດ ✨','ဒီနေ့ မမျှော်လင့်ထားတဲ့ သတင်းကောင်းလေး ရပါစေ ✨'],
  ['มีอะไรติดขัด ขอให้มีคนช่วยได้ทันนะ 🧡','Hope help is nearby whenever you need it 🧡','ຖ້າພົບບັນຫາ ຂໍໃຫ້ມີຄົນຊ່ວຍທັນເວລາ 🧡','အခက်အခဲရှိရင် အချိန်မီ ကူညီမယ့်သူ ရှိပါစေ 🧡'],
  ['ขอให้ได้หัวเราะกับเพื่อนร่วมทีมสักครั้งวันนี้ 😄','Hope you share a laugh with a teammate today 😄','ຂໍໃຫ້ໄດ້ຫົວກັບໝູ່ຮ່ວມທີມມື້ນີ້ 😄','ဒီနေ့ အဖွဲ့သားတွေနဲ့ အတူ ရယ်မောရပါစေ 😄'],
  ['พักสักนิดได้เสมอเมื่อรู้สึกเหนื่อย 🍃','It’s okay to take a breather when you’re tired 🍃','ເມື່ອເມື່ອຍ ພັກຈັກໜ້ອຍໄດ້ເດີ 🍃','ပင်ပန်းရင် ခဏနားလို့ ရပါတယ် 🍃'],
  ['ขอให้วันนี้มีจังหวะสบาย ๆ ให้หายใจบ้าง 🌤️','Hope there’s a quiet moment to catch your breath today 🌤️','ຂໍໃຫ້ມີເວລາສະບາຍໆໃຫ້ໄດ້ພັກຫາຍໃຈແນ່ 🌤️','ဒီနေ့ စိတ်အေးလက်အေး နားချိန်လေး ရပါစေ 🌤️'],
  ['ขอให้งานที่ตั้งใจไว้สำเร็จไปทีละอย่าง 🍇','Hope your plans fall into place one by one 🍇','ຂໍໃຫ້ວຽກທີ່ຕັ້ງໃຈໄວ້ສຳເລັດເທື່ອລະຢ່າງ 🍇','စီစဉ်ထားတဲ့ အလုပ်တွေ တစ်ခုပြီးတစ်ခု အောင်မြင်ပါစေ 🍇'],
  ['ขอบคุณที่ช่วยกันดูแลคนรอบตัว 🌼','Thanks for looking out for the people around you 🌼','ຂອບໃຈທີ່ຊ່ວຍດູແລຄົນອ້ອມຂ້າງ 🌼','ပတ်ဝန်းကျင်က လူတွေကို ဂရုစိုက်ပေးလို့ ကျေးဇူးတင်ပါတယ် 🌼'],
  ['ขอให้วันนี้ได้ภูมิใจกับงานสักเรื่อง ☀️','Hope you find one thing to feel proud of today ☀️','ຂໍໃຫ້ມື້ນີ້ມີວຽກຈັກຢ່າງທີ່ເຈົ້າພູມໃຈ ☀️','ဒီနေ့ ဂုဏ်ယူရမယ့် အလုပ်တစ်ခု ရှိပါစေ ☀️'],
  ['ขอให้วันนี้เดินทางสะดวกทั้งไปและกลับ 🏡','Wishing you an easy trip to work and back 🏡','ຂໍໃຫ້ມື້ນີ້ເດີນທາງສະດວກທັງໄປແລະກັບ 🏡','ဒီနေ့ အလုပ်သွားအပြန် လမ်းခရီး အဆင်ပြေပါစေ 🏡'],
  ['ขอให้ปัญหาที่เจอวันนี้แก้ได้ง่ายกว่าที่คิด 🍍','Hope any bumps today are easier to handle than expected 🍍','ຂໍໃຫ້ບັນຫາມື້ນີ້ແກ້ໄດ້ງ່າຍກວ່າທີ່ຄິດ 🍍','ဒီနေ့ ကြုံရတဲ့ ပြဿနာတွေ ထင်ထားတာထက် လွယ်လွယ်ဖြေရှင်းနိုင်ပါစေ 🍍'],
  ['ถ้าวันนี้เร่งรีบ ลองหายใจลึก ๆ สักครั้งนะ 🌿','If things feel rushed, take one deep breath 🌿','ຖ້າມື້ນີ້ຮີບຮ້ອນ ລອງຫາຍໃຈເລິກໆຈັກເທື່ອເດີ 🌿','ဒီနေ့ အလျင်လိုနေရင် အသက်ပြင်းပြင်း တစ်ချက်ရှူကြည့်ပါ 🌿'],
  ['ขอให้ได้เรียนรู้อะไรดี ๆ จากกันวันนี้ 🍎','Hope you get to learn something good from each other 🍎','ຂໍໃຫ້ມື້ນີ້ໄດ້ຮຽນຮູ້ເລື່ອງດີໆຈາກກັນ 🍎','ဒီနေ့ အချင်းချင်းဆီက ကောင်းတဲ့အရာတစ်ခု သင်ယူရပါစေ 🍎'],
  ['ขอบคุณทุกแรงที่ช่วยให้งานเดินหน้าค่ะ 🥑','Thanks for everything you do to keep things moving 🥑','ຂອບໃຈທຸກແຮງທີ່ຊ່ວຍໃຫ້ວຽກກ້າວໜ້າ 🥑','အလုပ်တွေ ရှေ့ဆက်နိုင်အောင် ကူညီပေးလို့ ကျေးဇူးတင်ပါတယ် 🥑'],
  ['ขอให้ช่วงพักวันนี้ได้พักจริง ๆ นะ 🍈','Hope your break feels like a real break today 🍈','ຂໍໃຫ້ຊ່ວງພັກມື້ນີ້ໄດ້ພັກແທ້ໆເດີ 🍈','ဒီနေ့ နားချိန်မှာ ကောင်းကောင်း အနားယူရပါစေ 🍈'],
  ['ขอให้วันนี้ได้ทำงานกับทีมแบบสบายใจ 💛','Hope working together feels easy and comfortable today 💛','ຂໍໃຫ້ມື້ນີ້ເຮັດວຽກກັບທີມຢ່າງສະບາຍໃຈ 💛','ဒီနေ့ အဖွဲ့နဲ့ စိတ်အေးလက်အေး အလုပ်လုပ်ရပါစေ 💛'],
  ['ขอให้วันทำงานนี้จบลงด้วยเรื่องดี ๆ 🌙','Hope this workday ends on a good note 🌙','ຂໍໃຫ້ມື້ເຮັດວຽກນີ້ສິ້ນສຸດດ້ວຍເລື່ອງດີໆ 🌙','ဒီနေ့ အလုပ်ချိန်ကို ကောင်းမွန်စွာ အဆုံးသတ်နိုင်ပါစေ 🌙'],
];
for (const [index, code] of ['th','en','lo','my'].entries()) {
  welcome[code].messages.push(...extraWelcomeMessages.map(row => row[index]));
}
let selectedLanguage;
try { selectedLanguage = localStorage.getItem('hr-welcome-language'); } catch {}
let language = Object.hasOwn(welcome, selectedLanguage) ? selectedLanguage : 'th';
const messageIndex = (() => {
  const key = 'hr-welcome-last-message';
  const count = welcome.th.messages.length;
  let last = -1;
  try { last = Number(localStorage.getItem(key) ?? -1); } catch {}
  const exclude = Number.isInteger(last) && last >= 0 && last < count;
  const draw = Math.floor(Math.random() * (count - Number(exclude)));
  const next = exclude && draw >= last ? draw + 1 : draw;
  try { localStorage.setItem(key,String(next)); } catch {}
  return next;
})();
let welcomeTeam = 'general';

// Values remain in their original language. Only interface labels are translated.
const interfaceText = {
  'เข้าสู่ระบบ LINE ใหม่': ['Log in to LINE again','ເຂົ້າ LINE ໃໝ່','LINE ဖြင့် ပြန်ဝင်ရန်'],
  'ลงเวลาเข้า–ออก': ['Time clock','ລົງເວລາເຂົ້າ–ອອກ','အလုပ်ဝင်/ဆင်းချိန်'],
  'ใช้ตำแหน่งและรูปถ่ายเพื่อบันทึกเวลาเข้า–ออก': ['Use your location and photo to record attendance','ໃຊ້ຕຳແໜ່ງ ແລະ ຮູບຖ່າຍເພື່ອລົງເວລາ','အချိန်မှတ်ရန် တည်နေရာနှင့် ဓာတ်ပုံ အသုံးပြုပါ'],
  'ข้อมูลของฉัน': ['My information','ຂໍ້ມູນຂອງຂ້ອຍ','ကျွန်ုပ်၏အချက်အလက်'],
  'กลับหน้าลงเวลา': ['Back to time clock','ກັບໜ້າລົງເວລາ','အချိန်မှတ်စာမျက်နှာသို့ ပြန်ရန်'],
  'กลับหน้า Admin Center': ['Back to Admin Center','ກັບໄປ Admin Center','Admin Center သို့ ပြန်ရန်'],
  'กลับหน้าลงเวลาของฉัน': ['Back to my time clock','ກັບໜ້າລົງເວລາຂອງຂ້ອຍ','ကိုယ်ပိုင်အချိန်မှတ်စာမျက်နှာသို့ ပြန်ရန်'],
  'ขอแก้ไขข้อมูล': ['Request a change','ຂໍແກ້ໄຂຂໍ້ມູນ','အချက်အလက်ပြင်ရန် တောင်းဆိုရန်'],
  'ส่งให้เจ้าของอนุมัติ': ['Send to owner for approval','ສົ່ງໃຫ້ເຈົ້າຂອງອະນຸມັດ','အတည်ပြုရန် ပိုင်ရှင်ထံ ပေးပို့ရန်'],
  'รหัสพนักงาน': ['Employee ID','ລະຫັດພະນັກງານ','ဝန်ထမ်းနံပါတ်'],
  'ชื่อ': ['First name','ຊື່','အမည်'],
  'นามสกุล': ['Last name','ນາມສະກຸນ','မျိုးရိုးအမည်'],
  'ชื่อเล่น': ['Nickname','ຊື່ຫຼິ້ນ','အမည်ပြောင်'],
  'วันเกิด': ['Date of birth','ວັນເກີດ','မွေးသက္ကရာဇ်'],
  'เอกสารประจำตัว': ['Identity document','ເອກະສານປະຈຳຕົວ','အထောက်အထားစာရွက်စာတမ်း'],
  'เลขเอกสาร': ['Document number','ເລກເອກະສານ','စာရွက်စာတမ်းနံပါတ်'],
  'บัตรประชาชน': ['National ID card','ບັດປະຈຳຕົວ','နိုင်ငံသားစိစစ်ရေးကတ်'],
  'หนังสือเดินทาง': ['Passport','ໜັງສືຜ່ານແດນ','နိုင်ငံကူးလက်မှတ်'],
  'ธนาคาร': ['Bank','ທະນາຄານ','ဘဏ်'],
  'เลขบัญชี': ['Account number','ເລກບັນຊີ','ဘဏ်စာရင်းနံပါတ်'],
  'ที่อยู่ตามทะเบียนบ้าน': ['Registered address','ທີ່ຢູ່ຕາມທະບຽນບ້ານ','အိမ်ထောင်စုစာရင်းပါလိပ်စာ'],
  'ที่อยู่ที่ติดต่อได้': ['Contact address','ທີ່ຢູ່ຕິດຕໍ່','ဆက်သွယ်ရန်လိပ်စာ'],
  'ใช้ที่อยู่ตามทะเบียนบ้านเป็นที่อยู่ติดต่อ': ['Use registered address as contact address','ໃຊ້ທີ່ຢູ່ທະບຽນບ້ານເປັນທີ່ຢູ່ຕິດຕໍ່','မှတ်ပုံတင်လိပ်စာကို ဆက်သွယ်ရန်လိပ်စာအဖြစ် သုံးရန်'],
  '⏱️ การมาสายปีนี้': ['⏱️ Late arrivals this year','⏱️ ການມາຊ້າປີນີ້','⏱️ ယခုနှစ် နောက်ကျမှုများ'],
  '🕒 ประวัติลงเวลาตามรอบ': ['🕒 Time records by period','🕒 ປະຫວັດລົງເວລາຕາມຮອບ','🕒 ကာလအလိုက် အချိန်မှတ်တမ်း'],
  '🗓️ ตารางงานของฉัน': ['🗓️ My schedule','🗓️ ຕາຕະລາງວຽກຂອງຂ້ອຍ','🗓️ ကျွန်ုပ်၏ အလုပ်ဇယား'],
  '🌿 การลาและสิทธิ์คงเหลือ': ['🌿 Leave and balances','🌿 ການລາ ແລະ ສິດທີ່ເຫຼືອ','🌿 ခွင့်နှင့် လက်ကျန်ရက်များ'],
  'ลาป่วย': ['Sick leave','ລາປ່ວຍ','ဆေးခွင့်'],
  'ลาพักร้อน': ['Annual leave','ລາພັກປະຈຳປີ','နှစ်ပတ်လည်ခွင့်'],
  'อื่น ๆ': ['Other','ອື່ນໆ','အခြား'],
  'ประวัติคำขอ': ['Request history','ປະຫວັດຄຳຂໍ','တောင်းဆိုမှုမှတ်တမ်း'],
  'ประเภท': ['Type','ປະເພດ','အမျိုးအစား'],
  'วันเริ่ม': ['Start date','ວັນເລີ່ມ','စတင်ရက်'],
  'วันสิ้นสุด': ['End date','ວັນສິ້ນສຸດ','ပြီးဆုံးရက်'],
  'ส่งคำขอ': ['Submit request','ສົ່ງຄຳຂໍ','တောင်းဆိုချက် ပေးပို့ရန်'],
  'ดูรายการ': ['View records','ເບິ່ງລາຍການ','မှတ်တမ်းများကြည့်ရန်'],
  'รอบตารางงาน': ['Schedule period','ຮອບຕາຕະລາງວຽກ','အလုပ်ဇယားကာလ'],
  'ดูรอบนี้': ['View period','ເບິ່ງຮອບນີ້','ကာလကိုကြည့်ရန်'],
  'รอบปัจจุบัน': ['Current period','ຮອບປັດຈຸບັນ','လက်ရှိကာလ'],
  'รอบก่อนหน้า': ['Previous period','ຮອບກ່ອນ','ယခင်ကာလ'],
  'ภาพรวม': ['Overview','ພາບລວມ','ခြုံငုံကြည့်ရန်'],
  'พนักงาน': ['Employees','ພະນັກງານ','ဝန်ထမ်းများ'],
  'ตารางงานและการลา': ['Scheduling and leave','ຕາຕະລາງວຽກ ແລະ ການລາ','အလုပ်ဇယားနှင့် ခွင့်'],
  'ค่าใช้จ่ายและเงินเบิก': ['Expenses and advances','ຄ່າໃຊ້ຈ່າຍ ແລະ ເງິນເບີກ','ကုန်ကျစရိတ်နှင့် ကြိုတင်ငွေ'],
  'รายชื่อพนักงาน': ['Employee directory','ລາຍຊື່ພະນັກງານ','ဝန်ထမ်းစာရင်း'],
  'ข้อมูลการเข้างาน': ['Attendance','ຂໍ້ມູນການເຂົ້າວຽກ','အလုပ်တက်ရောက်မှု'],
  'คำขอแก้เวลาเข้า–ออกงาน': ['Time adjustment requests','ຄຳຂໍແກ້ເວລາເຂົ້າ–ອອກ','အချိန်ပြင်ဆင်ရန် တောင်းဆိုချက်များ'],
  'อนุมัติพนักงานใหม่': ['Review applications','ກວດໃບສະໝັກ','လျှောက်လွှာများ စစ်ဆေးရန်'],
  'สมัครพนักงานใหม่': ['Employee registration','ສະໝັກພະນັກງານໃໝ່','ဝန်ထမ်းအသစ် စာရင်းသွင်းရန်'],
  'จัดตารางงาน': ['Manage schedules','ຈັດຕາຕະລາງວຽກ','အလုပ်ဇယား စီမံရန်'],
  'อนุมัติใบลา': ['Review leave','ກວດຄຳຂໍລາ','ခွင့်တောင်းဆိုချက် စစ်ဆေးရန်'],
  'ค่าใช้จ่ายพนักงาน': ['Employee expenses','ຄ່າໃຊ້ຈ່າຍພະນັກງານ','ဝန်ထမ်း ကုန်ကျစရိတ်'],
  'เบิกเงินล่วงหน้า': ['Pay advances','ເບີກເງິນລ່ວງໜ້າ','ကြိုတင်ငွေ'],
};
const localeIndex = {en:0,lo:1,my:2};
function uiText(text) {
  return interfaceText[text]?.[localeIndex[language]] ?? text;
}
const interfaceLabels = [];
if (document.createTreeWalker) {
  const walker = document.createTreeWalker(document.querySelector('main'), 4);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (Object.hasOwn(interfaceText, node.nodeValue.trim())) interfaceLabels.push([node,node.nodeValue]);
  }
}
function renderWelcome() {
  const copy = welcome[language];
  languageSelect.value = language;
  if (document.documentElement) document.documentElement.lang = language;
  for (const [node, original] of interfaceLabels) node.nodeValue = original.replace(original.trim(), uiText(original.trim()));
  greeting.lang = welcomeNote.lang = button.lang = language;
  greeting.textContent = copy.team[welcomeTeam] + ' ☀️';
  welcomeNote.textContent = copy.messages[messageIndex];
  button.textContent = copy.checkAccount;
  const checkIn = document.querySelector('[data-test-action="CHECK_IN"]');
  const checkOut = document.querySelector('[data-test-action="CHECK_OUT"]');
  checkIn.lang = checkOut.lang = language;
  checkIn.textContent = copy.in;
  checkOut.textContent = copy.out;
}

languageSelect.addEventListener('change', () => {
  language = Object.hasOwn(welcome, languageSelect.value) ? languageSelect.value : 'th';
  try { localStorage.setItem('hr-welcome-language', language); } catch {}
  renderWelcome();
});
renderWelcome();
const renew = document.getElementById('renew-session');
renew.addEventListener('click', () => {
  try {
    liff.logout();
    liff.login({ redirectUri: window.location.origin + '/liff/' });
  } catch {
    status.textContent = 'เริ่มเซสชันใหม่ไม่ได้ กรุณาเปิดจากลิงก์ HR for All';
  }
});
const pair = document.getElementById('pair');
const registration = document.getElementById('registration');
const registrationCopy = ${JSON.stringify(registrationStrings)};
const registrationFields = registration.elements;
const addressFields = ${JSON.stringify(registrationAddressFields)};
const addressHints = {
  th:'กรอกเฉพาะช่องที่มีในที่อยู่ของคุณ',
  en:'Fill in only the fields that apply to your address.',
  lo:'ຕື່ມສະເພາະຊ່ອງທີ່ມີໃນທີ່ຢູ່ຂອງທ່ານ',
  my:'သင့်လိပ်စာနှင့် သက်ဆိုင်သော အကွက်များကိုသာ ဖြည့်ပါ။',
};
const addressErrors = {
  th:'กรุณากรอกที่อยู่ที่ติดต่อได้อย่างน้อยหนึ่งช่อง',
  en:'Enter at least one part of your contact address.',
  lo:'ກະລຸນາຕື່ມທີ່ຢູ່ຕິດຕໍ່ຢ່າງໜ້ອຍໜຶ່ງຊ່ອງ',
  my:'ဆက်သွယ်ရန် လိပ်စာအကွက် အနည်းဆုံးတစ်ခု ဖြည့်ပါ။',
};
function formatRegistrationAddress(fields) {
  const labels = {house:'เลขที่',village:'หมู่',building:'อาคาร',alley:'ซอย',road:'ถนน',
    subdistrict:'แขวง/ตำบล',district:'เขต/อำเภอ',province:'จังหวัด'};
  return addressFields.flatMap(({key}) => {
    const value = fields['address_' + key].value.trim();
    return value ? [labels[key] ? labels[key] + ' ' + value : value] : [];
  }).join(' ');
}
let registrationBranches = [];
const registrationLanguages = {thai:'th',lao:'lo',myanmar:'my'};
const registrationLanguageLabels = {th:'ไทย',lo:'ລາວ',my:'မြန်မာ',en:'English'};
const birthdayCopy = {
  th:{day:'วัน',month:'เดือน',year:'ปี (ค.ศ.)',error:'กรุณาตรวจวัน เดือน และปีเกิด (ค.ศ.)'},
  en:{day:'Day',month:'Month',year:'Year (AD)',error:'Check the day, month and year of birth.'},
  lo:{day:'ວັນ',month:'ເດືອນ',year:'ປີ (ຄ.ສ.)',error:'ກະລຸນາກວດວັນ, ເດືອນ ແລະປີເກີດ.'},
  my:{day:'ရက်',month:'လ',year:'နှစ် (AD)',error:'မွေးသက္ကရာဇ် ရက်၊ လ၊ နှစ်ကို စစ်ပါ။'},
};
function registrationBirthDate(fields) {
  const [day, month, year] = [fields.birthDay.value, fields.birthMonth.value, fields.birthYear.value.trim()];
  if (!day && !month && !year) return '';
  if (!day || !month || !/^[0-9]{4}$/.test(year) || +year < 1900) return null;
  const date = year+'-'+month.padStart(2,'0')+'-'+day.padStart(2,'0');
  const parsed = new Date(date+'T00:00:00Z');
  const today = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Bangkok',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0,10) === date && date <= today ? date : null;
}
function renderRegistration() {
  const lang = registrationFields.formLanguage.value || 'th';
  const copy = registrationCopy[lang];
  registration.lang = lang;
  const month = registrationFields.birthMonth;
  const selectedMonth = month.value;
  const formatter = new Intl.DateTimeFormat(lang,{month:'short',timeZone:'UTC',calendar:'gregory'});
  month.replaceChildren(new Option('—',''),...Array.from({length:12},(_,index)=>
    new Option(formatter.format(new Date(Date.UTC(2000,index,1))),String(index+1))));
  month.value = selectedMonth;
  for (const node of registration.querySelectorAll('[data-birthday-text]')) {
    node.textContent = birthdayCopy[lang][node.dataset.birthdayText];
  }
  for (const node of registration.querySelectorAll('[data-registration-text]')) {
    node.textContent = copy[node.dataset.registrationText];
  }
  for (const {key,labels} of addressFields) {
    registration.querySelector('[data-registration-address="' + key + '"]').textContent = labels[lang];
  }
  registration.querySelector('[data-registration-address-hint]').textContent = addressHints[lang];
  const selected = registrationFields.option.value;
  registrationFields.option.replaceChildren(new Option(copy.pickBranch,''));
  for (const [code,key] of [[null,'office'],['PIKMEE','pikmee'],['CADO','cado']]) {
    const branches = registrationBranches.filter(item => item.employer_code === code);
    if (!branches.length) continue;
    const group = document.createElement('optgroup');
    group.label = copy[key];
    for (const item of branches) group.append(new Option(code === null ? copy.office : item.label,item.option_id));
    if (registrationFields.option.children.length > 1) registrationFields.option.append(document.createElement('hr'));
    registrationFields.option.append(group);
  }
  registrationFields.option.value = selected;
}
registration.addEventListener('change', event => {
  if (event.target === registrationFields.formLanguage) { renderRegistration(); return; }
  if (event.target !== registrationFields.nationality) return;
  const native = registrationLanguages[registrationFields.nationality.value] || 'th';
  const choices = native === 'th' ? ['th'] : [native,'en'];
  registrationFields.formLanguage.replaceChildren(...choices.map(lang => new Option(registrationLanguageLabels[lang],lang)));
  document.getElementById('registration-language').hidden = choices.length < 2;
  renderRegistration();
});
const applicationReview = document.getElementById('application-review');
const applicationList = document.getElementById('application-list');

async function loadApplicationReview() {
  const result = await fetch('/api/staging/application-review', { headers: requestHeaders() });
  if (!result.ok) return;
  const { applications, canAssignOfficeManager } = await result.json();
  applicationReview.hidden = false;
  applicationList.replaceChildren();
  if (!applications.length) applicationList.textContent = 'ยังไม่มีใบสมัครรอตรวจ';
  for (const application of applications) {
    const item = document.createElement('article');
    item.className = 'card application-card';
    const name = document.createElement('h3');
    name.textContent = application.first_name + ' ' + application.last_name + ' (' + application.nickname + ')';
    item.append(name,staffFields([
      ...(canAssignOfficeManager ? [
      ['สัญชาติ',({thai:'ไทย',lao:'ลาว',myanmar:'พม่า'})[application.nationality]],
      ['เพศ',({man:'ชาย',woman:'หญิง',another:'LGBTQ'})[application.gender]],['วันเกิด',application.birth_date],
      ['ประเภทเอกสาร',({id_card:'บัตรประชาชน',passport:'หนังสือเดินทาง'})[application.document_type]],
      ] : [['ชื่อ-นามสกุล',[application.first_name,application.last_name].filter(Boolean).join(' ')],['ชื่อเล่น',application.nickname]]),
      ['สาขา',application.label],['เบอร์โทร',application.mobile],['ที่อยู่ที่ติดต่อได้',application.contact_address],
      ['เอกสาร (บัตรประชาชน/พาสปอร์ต)',application.document_present ? '✓ มี' : '✕ ไม่มี'],
    ],true));
    const controls = document.createElement('div');
    controls.className = 'application-controls';
    const download = document.createElement('button');
    download.type = 'button';
    download.className = 'application-document';
    download.textContent = 'ดาวน์โหลดเอกสารสำหรับตรวจ';
    download.onclick = async () => {
      download.disabled = true;
      status.textContent = 'กำลังโหลดเอกสาร…';
      try {
        const result = await fetch('/api/staging/application-document?id=' + encodeURIComponent(application.application_id),
          { headers: requestHeaders() });
        if (!result.ok) throw new Error();
        const url = URL.createObjectURL(await result.blob());
        const link = document.createElement('a');
        link.href = url;
        link.download = result.headers.get('Content-Disposition').split('"')[1];
        item.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        status.textContent = 'ส่งเอกสารไปยังรายการดาวน์โหลดแล้ว';
      } catch {
        status.textContent = 'โหลดเอกสารไม่ได้ กรุณาตรวจสิทธิ์หรือเปิดรายการใหม่';
      } finally {
        download.disabled = false;
      }
    };
    if (canAssignOfficeManager && application.document_present) controls.append(download);
    const role = document.createElement('select');
    if (canAssignOfficeManager && application.branch_id === 'TEST-OFFICE') {
      role.append(new Option('พนักงานออฟฟิศ', 'STAFF'), new Option('หัวหน้าออฟฟิศ', 'OFFICE_MANAGER'));
      const roleLabel = document.createElement('label');
      roleLabel.className = 'approval-role';
      roleLabel.append('สิทธิ์หลังอนุมัติ', role);
      controls.append(roleLabel);
    }
    const decisions = document.createElement('div');
    decisions.className = 'actions';
    for (const [decision, label] of [['APPROVED', 'อนุมัติ'], ['REJECTED', 'ปฏิเสธ']]) {
      const control = document.createElement('button');
      control.type = 'button';
      control.textContent = label;
      if (decision === 'REJECTED') control.className = 'application-reject';
      control.onclick = async () => {
        if (!window.confirm(label + 'ใบสมัครนี้?')) return;
        try {
          const result = await fetch('/api/staging/application-review', {
            method: 'POST', headers: requestHeaders(), body: JSON.stringify({id: application.application_id, decision, role:decision === 'APPROVED' ? role.value || 'STAFF' : undefined}),
          });
          status.textContent = result.ok ? 'บันทึกผลตรวจใบสมัครแล้ว' : 'บันทึกผลไม่ได้ กรุณาโหลดรายการใหม่';
          await loadApplicationReview();
        } catch {
          status.textContent = 'เชื่อมต่อไม่ได้ กรุณาลองอีกครั้ง';
        }
      };
      decisions.append(control);
    }
    controls.append(decisions);
    item.append(controls);
    applicationList.append(item);
  }
}
const applicationStatus = { PENDING: 'ส่งใบสมัครแล้ว รอตรวจ', APPROVED: 'ใบสมัครได้รับอนุมัติแล้ว', REJECTED: 'ใบสมัครไม่ผ่านการอนุมัติ' };

async function showRegistration() {
  const result = await fetch('/api/staging/registration', {headers: requestHeaders()});
  const data = await result.json();
  if (result.status === 403 && data.error === 'employee_access_disabled') {
    registration.hidden = true;
    status.textContent = 'บัญชีนี้ถูกปิดสิทธิ์ กรุณาติดต่อเจ้าของระบบ';
    return;
  }
  if (!result.ok) throw new Error('registration unavailable');
  if (data.application) {
    registration.hidden = true;
    status.textContent = applicationStatus[data.application.status];
    return;
  }
  if (!data.options.length) {
    status.textContent = 'ยังไม่มีสาขาเปิดรับสมัคร กรุณาติดต่อผู้ดูแล';
    return;
  }
  registrationBranches = data.options;
  renderRegistration();
  registration.hidden = false;
  status.textContent = 'ยืนยัน LINE แล้ว กรอกใบสมัครได้เลย';
}
registration.addEventListener('invalid', event => {
  const label = event.target.closest('label')?.querySelector('[data-registration-text]')?.textContent;
  const lang = registrationFields.formLanguage.value || 'th';
  const message = document.getElementById('registration-preview-result');
  if (message.textContent) return;
  message.textContent = label ? registrationCopy[lang].error + ' · ' + label : registrationCopy[lang].error;
},true);
registration.addEventListener('input', () => {
  document.getElementById('registration-preview-result').textContent = '';
});
async function prepareRegistrationDocument(file) {
  const heif = /heic|heif/i.test(file.type) || /[.](heic|heif)$/i.test(file.name);
  if (file.size <= 750000 && !heif) return file;
  if (file.size > 24000000 || !(heif || file.type.startsWith('image/') || /[.](jpe?g|png)$/i.test(file.name))) {
    throw new Error('registration_document_size');
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('registration_document_size'));
      image.src = url;
    });
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    const longSide = Math.max(image.naturalWidth, image.naturalHeight);
    for (const [maxSide, quality] of [[2200, 0.9], [1800, 0.84], [1500, 0.76]]) {
      const scale = Math.min(1, maxSide / longSide);
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const jpeg = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (jpeg?.type === 'image/jpeg' && jpeg.size <= 750000) return jpeg;
    }
    throw new Error('registration_document_size');
  } finally {
    URL.revokeObjectURL(url);
  }
}
registration.addEventListener('submit', async event => {
  event.preventDefault();
  const fields = registration.elements;
  const lang = fields.formLanguage.value || 'th';
  const copy = registrationCopy[lang];
  const birthDate = registrationBirthDate(fields);
  if (birthDate === null) {
    document.getElementById('registration-preview-result').textContent = birthdayCopy[lang].error;
    fields.birthDay.focus();
    return;
  }
  const contactAddress = formatRegistrationAddress(fields);
  if (!contactAddress) {
    document.getElementById('registration-preview-result').textContent = addressErrors[lang];
    fields.address_house.focus();
    return;
  }
  document.getElementById('registration-preview-result').textContent = '';
  if (registrationPreviewMode) {
    document.getElementById('registration-preview-result').textContent = 'ตัวอย่าง · ' + copy.sent;
    return;
  }
  const feedback = document.getElementById('registration-preview-result');
  const file = fields.document.files[0];
  if (!file) {
    feedback.textContent = copy.fileHint;
    fields.document.focus();
    return;
  }
  const submit = registration.querySelector('button[type="submit"]');
  submit.disabled = true;
  feedback.textContent = ({th:'กำลังส่งใบสมัคร…',en:'Submitting application…',lo:'ກຳລັງສົ່ງໃບສະໝັກ…',my:'လျှောက်လွှာ တင်နေပါသည်…'})[lang];
  try {
    const documentFile = await prepareRegistrationDocument(file);
    const bytes = new Uint8Array(await documentFile.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    const result = await fetch('/api/staging/registration', {
      method: 'POST', headers: requestHeaders(),
      body: JSON.stringify({
        firstName: fields.firstName.value, lastName: fields.lastName.value, nickname: fields.nickname.value,
        mobile: fields.mobile.value, nationality: fields.nationality.value,
        birthDate, contactAddress,
        gender: fields.gender.value, option: fields.option.value, documentType: fields.documentType.value,
        documentBase64: btoa(binary),
      }),
    });
    const data = await result.json();
    if (!result.ok) {
      feedback.textContent = data.error === 'invalid_name_language' ? copy.nameHint : data.error === 'document_too_large' ? copy.fileHint : copy.error;
      return;
    }
    registration.reset();
    registration.hidden = true;
    status.textContent = copy.sent;
  } catch (error) {
    feedback.textContent = error.message === 'registration_document_size' ? ({
      th:'ไฟล์นี้ยังส่งไม่ได้ กรุณาแนบรูป JPG/PNG ที่อ่านชัด หรือ PDF ไม่เกิน 750 KB แล้วกดส่งอีกครั้ง',
      en:'This file could not be submitted. Choose a clear JPG/PNG image or a PDF under 750 KB and try again.',
      lo:'ສົ່ງໄຟລ໌ນີ້ບໍ່ໄດ້. ເລືອກຮູບ JPG/PNG ທີ່ຊັດ ຫຼື PDF ບໍ່ເກີນ 750 KB.',
      my:'ဤဖိုင်ကို ပို့၍မရပါ။ ကြည်လင်သော JPG/PNG သို့မဟုတ် 750 KB အောက် PDF ကို ရွေးပါ။',
    })[lang] : copy.error;
  } finally { submit.disabled = false; }
});
const attendance = document.getElementById('test-attendance');
let managerClock = false;
let mobileManagerClock = false;
let officeClock = false;
let officeBreakState = null;
let officeBreakTimer;
const officeBreakPanel = document.getElementById('office-break');
const officeBreakToggle = document.getElementById('office-break-toggle');
const officeBreakStatus = document.getElementById('office-break-status');

function renderOfficeBreak() {
  clearTimeout(officeBreakTimer);
  const active = officeBreakState && !officeBreakState.endedAt;
  officeBreakPanel.hidden = !officeClock || attendance.hidden;
  officeBreakToggle.textContent = active ? 'กลับจากพัก' : 'เริ่มพัก';
  officeBreakToggle.disabled = !active && (!openCheckIn || Boolean(officeBreakState?.endedAt));
  const timer = document.getElementById('office-break-timer');
  if (active) {
    const remaining = Date.parse(officeBreakState.startedAt) + 3600000 - Date.now();
    timer.textContent = remaining > 0 ? 'เหลือเวลาพัก ' + Math.ceil(remaining/60000) + ' นาที' :
      'พักครบ 1 ชั่วโมงแล้ว กดกลับจากพักเมื่อกลับถึงที่ทำงาน';
    if (remaining > 0) officeBreakTimer = setTimeout(renderOfficeBreak,Math.min(remaining,60000));
  } else {
    const elapsed = officeBreakState && Date.parse(officeBreakState.endedAt) - Date.parse(officeBreakState.startedAt);
    timer.textContent = officeBreakState?.endedAt ? 'บันทึกเวลาพัก ' + Math.floor(elapsed/60000) + ' นาที' +
      (elapsed > 3600000 ? ' · เกิน 1 ชั่วโมง' : '') : 'พักได้ 1 ชั่วโมงหลังเช็กอิน';
  }
}

async function loadOfficeBreak() {
  if (!officeClock || attendance.hidden) return;
  try {
    const result = await fetch('/api/staging/office-break',{headers:requestHeaders()});
    if (!result.ok) throw new Error();
    officeBreakState = (await result.json()).break;
    officeBreakStatus.textContent = '';
    renderOfficeBreak();
  } catch {
    officeBreakPanel.hidden = false;
    officeBreakToggle.disabled = true;
    officeBreakStatus.textContent = 'โหลดเวลาพักไม่ได้ กรุณาเปิดแอปใหม่';
  }
}
officeBreakToggle.addEventListener('click',async () => {
  const action = officeBreakState && !officeBreakState.endedAt ? 'END' : 'START';
  officeBreakToggle.disabled = true;
  try {
    const result = await fetch('/api/staging/office-break',{method:'POST',headers:requestHeaders(),body:JSON.stringify({action})});
    if (!result.ok) throw new Error();
    officeBreakState = (await result.json()).break;
    officeBreakStatus.textContent = action === 'START' ? 'บันทึกเวลาเริ่มพักแล้ว' : 'บันทึกเวลากลับจากพักแล้ว';
  } catch {
    officeBreakStatus.textContent = 'บันทึกเวลาพักไม่ได้ กรุณาตรวจสถานะเช็กอินแล้วลองอีกครั้ง';
  } finally { renderOfficeBreak(); }
});
let staffRegistrationPhase = false;
const pending = new Map();
const officeWorkday = document.getElementById('office-workday');
const latestAttendance = document.getElementById('latest-attendance');

function renderWorkday(schedule, latest) {
  officeWorkday.hidden = !schedule;
  if (schedule?.kind === 'standard') {
    officeWorkday.textContent = 'กะมาตรฐานวันนี้ ' + schedule.startTime + '–' + schedule.endTime +
      ' น. พัก ' + schedule.breakMinutes + ' นาที';
  } else if (schedule) {
    officeWorkday.textContent = schedule.kind === 'no_default_shift' ? 'วันนี้ไม่มีกะมาตรฐานออฟฟิศ' : 'ยังไม่มีข้อมูลปฏิทินออฟฟิศสำหรับวันนี้';
  }
  latestAttendance.hidden = !latest;
  if (latest) {
    latestAttendance.textContent = 'ล่าสุด ' + (latest.action === 'CHECK_IN' ? 'เช็กอิน' : 'เช็กเอาต์') +
      ' ' + formatThaiTime(latest.recorded_at);
  }
}
const manual = document.getElementById('manual-checkout');
const review = document.getElementById('checkout-review');
const reviewList = document.getElementById('review-list');
const thaiDate = new Intl.DateTimeFormat('th-TH-u-ca-gregory-nu-latn', {
  timeZone: 'Asia/Bangkok', weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric',
});
const thaiClock = new Intl.DateTimeFormat('th-TH', {
  timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
function formatThaiDate(value) {
  const parts = Object.fromEntries(thaiDate.formatToParts(new Date(value)).map(({type, value}) => [type, value]));
  return parts.weekday + ' ' + parts.day + '/' + parts.month + '/' + parts.year;
}
const formatThaiTime = time => formatThaiDate(time) + ' ' + thaiClock.format(new Date(time)) + ' น.';
for (const input of document.querySelectorAll('input[type="date"], input[type="datetime-local"]')) {
  const form = input.form;
  const preview = input.nextElementSibling;
  input.addEventListener('input', () => {
    preview.textContent = !input.value ? '' : input.type === 'date' ?
      formatThaiDate(input.value) : formatThaiTime(input.value + '+07:00');
  });
  form.addEventListener('reset', () => { preview.textContent = ''; });
}
const requestHeaders = () => ({Authorization: 'Bearer ' + liff.getIDToken(), 'Content-Type': 'application/json'});
const managerPages = [
  ['ภาพรวม', [
    ['ข้อมูลการเข้างาน', 'team-attendance', 'ปฏิทินและเวลาเข้า–ออกตามสาขา'],
    ['คำขอแก้เวลาเข้า–ออกงาน', 'checkout-review', 'เพิ่มคำขอย้อนหลังและตรวจผลอนุมัติ'],
    ['ประกาศบริษัท', 'company-notices', 'วันหยุดนักขัตฤกษ์และสิทธิ์การลา · ฉบับร่าง'],
    ['ส่งออกเวลาเข้า–ออก', 'attendance-export', 'Excel รวมทุกสาขาในกลุ่มที่เลือก'],
  ]],
  ['พนักงาน', [
    ['รายชื่อพนักงาน', 'staff-directory', 'ค้นตามสาขาและดูสถานะสิทธิ์'],
    ['อนุมัติพนักงานใหม่', 'application-review', 'ตรวจใบสมัครและเอกสารแนบ'],
  ]],
  ['ตารางงานและการลา', [
    ['จัดตารางงาน', 'shift-admin', 'จัดกะรายวันและคัดลอกกะหลายวันในงวดเดียว'],
    ['อนุมัติใบลา', 'leave-review', 'ตรวจคำขอลาที่ยังรออนุมัติ'],
  ]],
  ['ค่าใช้จ่ายและเงินเบิก', [
    ['ค่าใช้จ่ายพนักงาน', 'staff-expenses', 'บันทึกรายการหักรายคน'],
    ['เบิกเงินล่วงหน้า', 'staff-advances', 'กรอกยอดตามสาขาและบันทึกพร้อมกัน'],
  ]],
];
const ownerPages = [
  ['ข้อมูลพนักงาน', [
    ['ตัวอย่างข้อมูลของฉัน', 'profile-preview', 'ดูหน้าพนักงานด้วยข้อมูลสมมติ'],
    ['อนุมัติแก้ไขข้อมูล', 'profile-review', 'ตรวจคำขอแก้ข้อมูลส่วนตัว'],
  ]],
  ['เงินเดือน', [
    ['รอบและสลิปเงินเดือน', '', 'ตรวจ ล็อก และเผยแพร่สลิปตามรอบ'],
  ]],
];
const historyForm = document.getElementById('history-form');
const myScheduleForm = document.getElementById('my-schedule-form');
const leaveForm = document.getElementById('leave-form');
const leaveTypes = { SICK: 'ลาป่วย', VACATION: 'ลาพักร้อน', OTHER: 'อื่น ๆ' };
const leaveStates = { PENDING: 'รออนุมัติ', APPROVED: 'อนุมัติแล้ว', REJECTED: 'ปฏิเสธแล้ว', CANCELLED: 'ยกเลิกแล้ว' };
const registrationPreviewMode = ${registrationPreview ? 'true' : 'false'};
const profilePreviewMode = ${profilePreview ? 'true' : 'false'};
const staffPreviewMode = ${profilePreview && staffOnboardingOnly(env) ? 'true' : 'false'};
const onboardingOnly = ${staffOnboardingOnly(env) ? 'true' : 'false'};
const previewPeriod = {startDate:'2026-11-21',endDate:'2026-12-20'};
function previewProfileData(path) {
  if (path === 'my-profile' && staffPreviewMode) return {registrationOnly:true,available:true,registration:{
    first_name:'พิมพ์ใจ',last_name:'สดใส',nickname:'ส้ม',birth_date:'1998-08-15',
    gender:'woman', birthday_greeting:1,document_type:'id_card',branch_name:'ออฟฟิศ',
  }};
  if (path === 'my-profile') return {
    available:true, employeeCode:'DEMO-01', profile:{
      first_name:'พิมพ์ใจ',last_name:'สดใส',nickname:'ส้ม',birth_date:'1998-08-15',identity_type:'national_id',
      identity_number:'0000000000000',bank_name:'ธนาคารตัวอย่าง',bank_account_no:'000-0-00000-0',
      registered_address:'บ้านเลขที่ 99 ถนนตัวอย่าง กรุงเทพมหานคร',current_address:'บ้านเลขที่ 99 ถนนตัวอย่าง กรุงเทพมหานคร',same_address:true,
    },
    lateness:{start:'2026-01-01',end:'2026-12-09',count:1,withoutSchedule:0,history:[
      {date:'2026-12-08',minutes:4,scheduled:'2026-12-08T02:00:00Z',checkIn:'2026-12-08T02:04:00Z'},
    ]},
  };
  if (path === 'leave') return {year:2026, balances:[
    {leave_type:'SICK',granted_days:30,remaining_days:29}, {leave_type:'VACATION',granted_days:8,remaining_days:6},
    {leave_type:'OTHER',granted_days:3,remaining_days:3},
  ],requests:[{request_id:'DEMO-LEAVE',leave_type:'VACATION',start_date:'2026-12-12',end_date:'2026-12-12',status:'APPROVED',charged_days:1}]};
  throw new Error('preview_only');
}
function profileRead(path) {
  if (!profilePreviewMode) return fetch('/api/staging/' + path, {headers:requestHeaders()});
  if (path.startsWith('my-schedule')) {
    const previous = path.endsWith('2026-11');
    const period = previous ? {startDate:'2026-10-21',endDate:'2026-11-20'} : previewPeriod;
    const count = Math.round((Date.parse(period.endDate) - Date.parse(period.startDate)) / 86400000) + 1;
    const days = Array.from({length:count},(_,i) => {
      const workDate = new Date(Date.parse(period.startDate) + i * 86400000).toISOString().slice(0,10);
      return i % 7 === 5 ? {workDate,kind:'off'} : {workDate,kind:'published',shifts:[{
        startsAt:workDate + 'T02:00:00Z',endsAt:workDate + 'T11:00:00Z',breakMinutes:60,branch:'พิคมี ชิดลม',
      }]};
    });
    return Response.json({month:previous ? '2026-11' : '2026-12',period,days,source:'published',allowed:['2026-12','2026-11']});
  }
  return Response.json({period:previewPeriod,leaves:[],events:[
    {action:'CHECK_OUT',work_date:'2026-12-08',recorded_at:'2026-12-08T11:00:00Z',branch_name:'พิคมี ชิดลม'},
    {action:'CHECK_IN',work_date:'2026-12-08',recorded_at:'2026-12-08T02:04:00Z',branch_name:'พิคมี ชิดลม'},
  ]});
}
async function leaveApi(path, data) {
  if (profilePreviewMode) return data ? {status:'PENDING'} : previewProfileData(path);
  const result = await fetch('/api/staging/' + path, { headers: requestHeaders(),
    ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}) });
  const value = await result.json();
  if (!result.ok) throw new Error(value.error);
  return value;
}
function leaveLine(row) {
  return uiText(leaveTypes[row.leave_type]) + ' · ' + formatThaiDate(row.start_date) +
    (row.start_date === row.end_date ? '' : ' ถึง ' + formatThaiDate(row.end_date));
}
const profileForm = document.getElementById('profile-form');
const profileEdit = document.getElementById('profile-edit');
const profileLabels = {
  first_name:'ชื่อ', last_name:'นามสกุล', nickname:'ชื่อเล่น', birth_date:'วันเกิด', identity_type:'เอกสารประจำตัว',
  identity_number:'เลขเอกสาร', bank_name:'ธนาคาร', bank_account_no:'เลขบัญชี',
  registered_address:'ที่อยู่ตามทะเบียนบ้าน', current_address:'ที่อยู่ที่ติดต่อได้',
};
function profileDetails(profile, code) {
  if (profile.registration_only) {
    return staffFields([['รหัสพนักงาน',code],['ชื่อ',profile.first_name],['นามสกุล',profile.last_name],
      ['ชื่อเล่น',profile.nickname],['วันเกิด',profile.birth_date],
      ['เพศ',({woman:'หญิง',man:'ชาย',another:'เพศอื่น / นอนไบนารี'})[profile.gender]],
      ['คำอวยพรวันเกิด',profile.birthday_greeting ? 'เปิด' : 'ปิด']], true);
  }
  const pairs = Object.entries(profileLabels).map(([key,label]) => [label,
    key === 'identity_type' ? ({national_id:'บัตรประชาชน',passport:'หนังสือเดินทาง'})[profile[key]] : profile[key]]);
  return staffFields([['รหัสพนักงาน', code], ...pairs], true);
}
function syncProfileAddress() {
  const same = profileForm.elements.same_address.checked;
  document.getElementById('profile-current-address').hidden = same;
  profileForm.elements.current_address.disabled = same;
}
profileForm.addEventListener('change', event => {
  if (event.target.name === 'same_address') syncProfileAddress();
});
profileEdit.addEventListener('click', () => {
  profileForm.hidden = !profileForm.hidden;
  if (!profileForm.hidden) profileForm.elements.first_name.focus();
});
let registrationProfile = false;
function showPersonalInformation(registrationOnly) {
  registrationProfile = registrationOnly;
  for (const name of ['gender','birthday_greeting']) profileForm.elements[name].closest('label').hidden = !registrationOnly;
  for (const name of ['identity_type','identity_number','bank_name','bank_account_no','registered_address','same_address','current_address']) {
    profileForm.elements[name].closest('label').hidden = registrationOnly;
  }
  document.getElementById('my-profile').hidden = false;
  for (const id of ['my-lateness','attendance-history','my-schedule','my-leave']) {
    document.getElementById(id).hidden = registrationOnly;
  }
  if (registrationOnly) void loadSelfProfile();
  else void Promise.all([loadSelfProfile(),loadLeave(false),loadMySchedule(),loadAttendanceHistory()]);
}

async function loadSelfProfile() {
  const status = document.getElementById('profile-status');
  const summary = document.getElementById('profile-summary');
  const lateness = document.getElementById('lateness-summary');
  status.textContent = 'กำลังโหลดข้อมูล…';
  profileForm.hidden = profileEdit.hidden = true;
  summary.replaceChildren();
  lateness.replaceChildren();
  try {
    const data = await leaveApi('my-profile');
    if (data.registrationOnly) {
      const item = data.registration ?? {};
      for (const name of ['first_name','last_name','nickname','birth_date','gender']) profileForm.elements[name].value = item[name] ?? '';
      profileForm.elements.birthday_greeting.checked = Boolean(item.birthday_greeting);
      profileEdit.hidden = !data.available || data.recent?.status === 'PENDING';
      status.textContent = data.recent?.status === 'PENDING' ? 'รอเจ้าของอนุมัติ ข้อมูลที่แสดงเป็นข้อมูลปัจจุบัน' :
        data.recent?.status === 'REJECTED' ? 'คำขอล่าสุดไม่ได้รับอนุมัติ' :
        !data.available ? 'การส่งคำขอจะเปิดเมื่อฐานข้อมูลพร้อม' :
        data.registration ? '' : 'ยังไม่มีข้อมูลจากแบบฟอร์มสมัคร สามารถส่งข้อมูลให้เจ้าของตรวจสอบได้';
      if (!data.registration) return;
      const fields = staffFields([
        ['ชื่อ',item.first_name],['นามสกุล',item.last_name],['ชื่อเล่น',item.nickname],
        ['วันเกิด',item.birth_date],['เพศ',({man:'ชาย',woman:'หญิง',another:'เพศอื่น / นอนไบนารี'})[item.gender]],
        ['เบอร์มือถือ',item.mobile],['ที่อยู่ที่ติดต่อได้',item.contact_address],['สัญชาติ',({thai:'ไทย',lao:'ลาว',myanmar:'พม่า'})[item.nationality]],['สาขาที่สมัคร',item.branch_name],
        ['ประเภทเอกสาร',({id_card:'บัตรประชาชน',passport:'พาสปอร์ต'})[item.document_type]],
      ], true);
      fields.classList.add('profile-table');
      summary.append(fields);
      return;
    }
    const fields = profileDetails(data.profile, data.employeeCode);
    fields.classList.add('profile-table');
    summary.append(fields);
    for (const name of Object.keys(profileLabels)) profileForm.elements[name].value = data.profile[name] ?? '';
    profileForm.elements.same_address.checked = data.profile.same_address === true;
    syncProfileAddress();
    profileEdit.hidden = !data.available || data.recent?.status === 'PENDING';
    status.textContent = !data.available ? 'การส่งคำขอแก้ไขจะเปิดเมื่อฐานข้อมูลพร้อม' :
      data.recent?.status === 'PENDING' ? 'คำขอแก้ไขรอเจ้าของอนุมัติ ข้อมูลที่แสดงเป็นข้อมูลปัจจุบัน' :
      data.recent?.status === 'REJECTED' ? 'คำขอล่าสุดไม่ได้รับอนุมัติ' : '';
    const report = data.lateness;
    const heading = document.createElement('p');
    heading.className = 'profile-metric';
    heading.textContent = formatThaiDate(report.start) + ' ถึง ' + formatThaiDate(report.end) + ' · มาสาย ' + report.count + ' ครั้ง';
    lateness.append(heading);
    if (report.withoutSchedule) {
      const hint = document.createElement('p');
      hint.textContent = 'มี ' + report.withoutSchedule + ' วันที่ลงเวลาแต่ไม่มีเวลาเริ่มงานให้เทียบ จึงยังไม่นับ';
      lateness.append(hint);
    }
    if (report.history.length) {
      const list = document.createElement('ul');
      for (const row of report.history) {
        const line = document.createElement('li');
        line.textContent = formatThaiDate(row.date) + ' · สาย ' + row.minutes + ' นาที' +
          (row.scheduled ? ' · เริ่ม ' + thaiClock.format(new Date(row.scheduled)) : '') +
          ' · เข้า ' + thaiClock.format(new Date(row.checkIn));
        list.append(line);
      }
      lateness.append(list);
    }
  } catch {
    status.textContent = 'โหลดประวัติส่วนตัวไม่ได้ กรุณาลองใหม่';
  }
}
profileForm.addEventListener('submit', async event => {
  event.preventDefault();
  const status = document.getElementById('profile-status');
  const button = profileForm.querySelector('button[type="submit"]');
  const names = registrationProfile ? ['first_name','last_name','nickname','birth_date','gender'] : Object.keys(profileLabels);
  const profile = Object.fromEntries(names.map(name => [name, profileForm.elements[name].value]));
  const preference = registrationProfile ? 'birthday_greeting' : 'same_address';
  profile[preference] = profileForm.elements[preference].checked;
  button.disabled = true;
  try {
    await leaveApi('my-profile', {profile});
    if (profilePreviewMode) {
      profileForm.hidden = true;
      status.textContent = 'ตัวอย่าง: ส่งคำขอให้เจ้าของอนุมัติแล้ว';
    } else await loadSelfProfile();
  } catch {
    status.textContent = 'ส่งคำขอไม่ได้ กรุณาตรวจข้อมูลแล้วลองอีกครั้ง';
  } finally {
    button.disabled = false;
  }
});
async function loadProfileReview() {
  const status = document.getElementById('profile-review-status');
  const list = document.getElementById('profile-review-list');
  list.replaceChildren();
  try {
    const {available,pending} = await leaveApi('profile-review');
    status.textContent = !available ? 'ระบบยังไม่พร้อมบันทึกคำขอ' : pending.length ? '' : 'ไม่มีคำขอรออนุมัติ';
    for (const row of pending) {
      const card = document.createElement('article');
      card.className = 'card';
      const title = document.createElement('h3');
      title.textContent = [row.profile.first_name,row.profile.last_name].join(' ');
      const fields = profileDetails(row.profile,row.employee_code);
      fields.classList.add('profile-table');
      card.append(title,fields);
      for (const [label,decision] of [['อนุมัติ','APPROVED'],['ปฏิเสธ','REJECTED']]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.onclick = async () => {
          if (!window.confirm(label + 'คำขอแก้ไขข้อมูลนี้ใช่ไหม?')) return;
          try {
            await leaveApi('profile-review',{id:row.request_id,decision});
            await loadProfileReview();
          } catch { status.textContent = 'บันทึกผลไม่ได้ กรุณาลองใหม่'; }
        };
        card.append(button);
      }
      list.append(card);
    }
  } catch { status.textContent = 'โหลดคำขอไม่ได้ กรุณาลองใหม่'; }
}

function leaveReviewDetails(row, currentYear) {
  const section = document.createElement('div');
  section.className = 'leave-review-details';
  const name = [row.first_name, row.last_name].filter(Boolean).join(' ');
  const heading = document.createElement('h3');
  heading.textContent = [name, row.nickname, row.employee_code, row.branch_name].filter(Boolean).join(' · ');
  const dates = document.createElement('p');
  dates.textContent = leaveLine(row) + ' (' + (Math.round((Date.parse(row.end_date) - Date.parse(row.start_date)) / 86400000) + 1) + ' วันตามปฏิทิน)';
  const reason = document.createElement('p');
  reason.textContent = row.reason ? 'เหตุผลที่แจ้ง: ' + row.reason : 'ไม่ได้ระบุเหตุผล';
  section.append(heading, dates, reason);
  for (const year of [...new Set(row.usage.map(item => item.year))].sort((a, b) => a - b)) {
    const table = document.createElement('table');
    table.className = 'admin-table';
    const caption = table.createCaption();
    caption.textContent = 'สิทธิ์ลาปี ' + year + (year === currentYear ? ' (ปีนี้)' : '');
    const header = table.createTHead().insertRow();
    for (const text of ['ประเภท', 'สิทธิ์ทั้งหมด', 'ใช้สิทธิ์แล้ว', 'ขออนุมัติ', 'คงเหลือสิทธิ์']) {
      const cell = document.createElement('th');
      cell.scope = 'col';
      cell.textContent = text;
      header.append(cell);
    }
    const tbody = table.createTBody();
    for (const item of row.usage.filter(item => item.year === year)) {
      const line = tbody.insertRow();
      if (item.leave_type === row.leave_type) line.style.fontWeight = '700';
      const requested = item.leave_type === row.leave_type ? Math.max(0,
        Math.round((Math.min(Date.parse(row.end_date), Date.parse(year + '-12-31')) -
          Math.max(Date.parse(row.start_date), Date.parse(year + '-01-01'))) / 86400000) + 1) : 0;
      for (const text of [leaveTypes[item.leave_type],
        item.granted_days == null ? 'ยังไม่ตั้ง' : item.granted_days + ' วัน',
        item.used_days + ' วัน', requested ? requested + ' วัน' : '—',
        item.granted_days == null ? '—' : (item.granted_days - item.used_days) + ' วัน']) {
        line.insertCell().textContent = text;
      }
    }
    const scroll = document.createElement('div');
    scroll.className = 'admin-table-scroll';
    scroll.append(table);
    section.append(scroll);
  }
  return section;
}

async function loadLeave(isReview) {
  const status = document.getElementById(isReview ? 'leave-review-status' : 'leave-status');
  const list = document.getElementById(isReview ? 'leave-queue' : 'leave-history');
  list.replaceChildren();
  status.textContent = 'กำลังโหลดคำขอ…';
  try {
    const data = await leaveApi(isReview ? 'leave-review' : 'leave');
    if (!isReview) {
      document.getElementById('leave-balances').textContent = data.balances.length ?
        'สิทธิ์ปี ' + data.year + ' · ' + data.balances.map(row =>
          leaveTypes[row.leave_type] + ' เหลือ ' + row.remaining_days + ' จาก ' + row.granted_days + ' วัน').join(' · ') :
        'ยังไม่มีข้อมูลสิทธิ์ลาของปีนี้';
    }
    if (!data.requests.length) list.textContent = isReview ? 'ไม่มีคำขอรออนุมัติ' : 'ยังไม่มีประวัติคำขอ';
    for (const row of data.requests) {
      const card = document.createElement('article');
      card.className = 'card';
      const info = document.createElement('p');
      info.textContent = (isReview ? row.employee_code + ' · ' : '') + leaveLine(row) +
        (isReview ? ' · ' + row.reason : ' · ' + leaveStates[row.status] +
          (row.status === 'APPROVED' ? ' · ใช้สิทธิ์ ' + (row.charged_days + (row.charged_days_end_year ?? 0)) + ' วัน' : ''));
      card.append(isReview ? leaveReviewDetails(row, data.year) : info);
      const controls = isReview ? [['อนุมัติ', 'APPROVED'], ['ปฏิเสธ', 'REJECTED']] :
        ['PENDING', 'APPROVED'].includes(row.status) ? [['ยกเลิกคำขอ', 'CANCELLED']] : [];
      for (const [label, decision] of profilePreviewMode ? [] : controls) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.onclick = async () => {
          const [daysInput, endYearInput] = card.querySelectorAll('input');
          if (decision === 'APPROVED' && (!daysInput.reportValidity() ||
            (endYearInput && !endYearInput.reportValidity()))) return;
          if (!window.confirm(label + 'ใช่ไหม?')) return;
          button.disabled = true;
          try {
            await leaveApi(isReview ? 'leave-review' : 'leave-cancel', {
              id: row.request_id, decision, days: daysInput?.valueAsNumber ?? null,
              endYearDays: endYearInput?.valueAsNumber ?? null,
            });
            await loadLeave(isReview);
          } catch {
            status.textContent = 'บันทึกไม่ได้ กรุณาตรวจสิทธิ์คงเหลือและสถานะคำขอ';
          } finally { button.disabled = false; }
        };
        card.append(button);
      }
      if (isReview) {
        for (const year of new Set([row.start_date.slice(0, 4), row.end_date.slice(0, 4)])) {
          const label = document.createElement('label');
          label.textContent = 'จำนวนวันที่ใช้สิทธิ์ปี ' + year + ' ';
          const input = document.createElement('input');
          input.type = 'number';
          input.min = '0';
          const usage = row.usage.find(item => item.year === Number(year) && item.leave_type === row.leave_type);
          const from = row.start_date > year + '-01-01' ? row.start_date : year + '-01-01';
          const to = row.end_date < year + '-12-31' ? row.end_date : year + '-12-31';
          const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
          if (usage?.granted_days != null) input.max = String(Math.max(0, Math.min(days, usage.granted_days - usage.used_days)));
          input.step = '1';
          input.required = true;
          label.append(input);
          card.insertBefore(label, card.querySelector('button'));
        }
      }
      list.append(card);
    }
    status.textContent = '';
  } catch {
    status.textContent = 'โหลดคำขอไม่ได้ กรุณาลองใหม่';
  }
}
leaveForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (profilePreviewMode) {
    document.getElementById('leave-status').textContent = 'ตัวอย่าง: ส่งคำขอลาแล้ว';
    return;
  }
  const status = document.getElementById('leave-status');
  const button = leaveForm.querySelector('button');
  button.disabled = true;
  status.textContent = 'กำลังส่งคำขอ…';
  try {
    await leaveApi('leave', Object.fromEntries(new FormData(leaveForm)));
    leaveForm.reset();
    await loadLeave(false);
    status.textContent = 'ส่งคำขอแล้ว · รออนุมัติ';
  } catch (error) {
    status.textContent = error.message === 'leave_overlap' ? 'มีคำขอในช่วงวันดังกล่าวแล้ว' :
      'ส่งคำขอไม่ได้ กรุณาตรวจเหตุผลและช่วงวันในปีเดียวกัน';
  } finally { button.disabled = false; }
});
const staffExpenseForm = document.getElementById('staff-expenses-form');
const staffAdvanceForm = document.getElementById('staff-advances-form');
const financeLabels = { office:'ออฟฟิศ', pikmee:'พิคมี', cado:'คาโด้', retail:'พิคมี / คาโด้' };
const baht = new Intl.NumberFormat('th-TH', { minimumFractionDigits:2, maximumFractionDigits:2 });
let financeRoster = [];
let financeReady = false;
let advancePlansAvailable = false;
let financeBatches = new Map();

function financePersonName(person) {
  return (person.name ? person.name + ' · ' : '') + person.employee_code;
}
function financeOptions(select, placeholder, rows) {
  select.replaceChildren(new Option(placeholder, ''), ...rows.map(([value, label]) => new Option(label, value)));
}
function refreshExpensePeople(resetBranch = false) {
  const { group, branch, employee } = staffExpenseForm.elements;
  const pool = financeRoster.filter(person => person.group === group.value);
  if (resetBranch) {
    const branches = new Map(pool.map(person => [person.branch_id, person.branch_name]));
    financeOptions(branch, 'เลือกสาขา', [...branches]);
    if (group.value === 'office' && branches.size === 1) branch.value = branches.keys().next().value;
  }
  financeOptions(employee, 'เลือกพนักงาน', pool.filter(person => person.branch_id === branch.value)
    .map(person => [person.source + ':' + person.employee_code, financePersonName(person)]));
}
function advanceDraft() {
  const rows = Array.from(document.querySelectorAll('#advance-rows input[data-employee-code]'));
  const filled = rows.filter(input => !input.disabled);
  const valid = filled.filter(input => input.valueAsNumber > 0 && input.validity.valid);
  const total = valid.reduce((sum, input) => sum + Math.round(input.valueAsNumber * 100), 0);
  document.getElementById('advance-draft-totals').textContent = 'ยอดที่กำลังกรอก ' + valid.length + ' คน · ' + baht.format(total / 100) + ' บาท';
  return filled;
}
function renderAdvanceRows() {
  const source = staffAdvanceForm.elements.source.value;
  const branches = new Map();
  for (const person of financeRoster.filter(person => person.source === source && person.payroll_group === 'retail')) {
    if (!branches.has(person.branch_id)) branches.set(person.branch_id, { name:person.branch_name, people:[] });
    branches.get(person.branch_id).people.push(person);
  }
  const cards = [];
  for (const {name, people} of branches.values()) {
    const card = document.createElement('section');
    card.className = 'card';
    const title = document.createElement('h3');
    title.textContent = name;
    card.append(title);
    for (const person of people) {
      const label = document.createElement('div');
      label.className = 'advance-person';
      const input = document.createElement('input');
      input.type = 'number';
      input.step = '0.01';
      input.min = '0.01';
      input.placeholder = '0.00';
      input.inputMode = 'decimal';
      input.dataset.employeeCode = person.employee_code;
      input.setAttribute("aria-label", "ยอดเบิกของ " + financePersonName(person));
      input.disabled = true;
      input.required = true;
      const selected = document.createElement("input");
      selected.type = "checkbox";
      selected.setAttribute("aria-label", "เลือก " + financePersonName(person));
      input.dataset.source = person.source;
      input.addEventListener('input', advanceDraft);
      const name = document.createElement("label");
      name.className = "inline-check";
      name.append(selected, financePersonName(person));
      const amountControls = document.createElement('div');
      const preset = document.createElement('select');
      preset.className = 'advance-amount-preset';
      preset.setAttribute('aria-label','เลือกยอดเบิกของ ' + financePersonName(person));
      preset.append(new Option('เลือกยอด',''),new Option('500 บาท','500'),
        new Option('1,000 บาท','1000'),new Option('1,500 บาท','1500'),new Option('อื่น ๆ','other'));
      preset.required = true;
      preset.disabled = true;
      input.hidden = true;
      const refreshAmount = () => {
        const custom = preset.value === 'other';
        preset.disabled = input.disabled = !selected.checked;
        input.hidden = !custom;
        input.required = custom;
        input.value = custom ? '' : preset.value;
        advanceDraft();
      };
      const plan = document.createElement('details');
      plan.hidden = true;
      const summary = document.createElement('summary');
      summary.textContent = 'ทยอยหักรายงวด';
      const installment = document.createElement('input');
      installment.type = 'number';
      installment.min = '0.01';
      installment.step = '0.01';
      installment.dataset.installment = '';
      const firstMonth = document.createElement('input');
      firstMonth.type = 'month';
      firstMonth.dataset.firstMonth = '';
      for (const [control,text] of [[installment,'ยอดหักต่องวด'],[firstMonth,'งวดแรก']]) {
        control.disabled = true;
        const field = document.createElement('label');
        field.append(text,control);
        plan.append(field);
      }
      plan.prepend(summary);
      plan.ontoggle = () => {
        installment.disabled = firstMonth.disabled = !plan.open || !selected.checked;
        installment.required = firstMonth.required = plan.open;
      };
      selected.onchange = () => {
        refreshAmount();
        plan.hidden = !selected.checked || !advancePlansAvailable;
        installment.disabled = firstMonth.disabled = !plan.open || plan.hidden;
      };
      preset.onchange = refreshAmount;
      amountControls.append(preset,input,plan);
      label.append(name, amountControls);
      card.append(label);
    }
    cards.push(card);
  }
  document.getElementById('advance-rows').replaceChildren(...cards);
  advanceDraft();
}
function renderAdvanceTotals(totals) {
  const source = staffAdvanceForm.elements.source.value;
  const rows = totals.map(period => {
    const sum = period.sums.find(item => item.source === source);
    const line = document.createElement('p');
    line.textContent = financeLabels[period.group] + ' · ' + period.startDate + ' ถึง ' + period.endDate +
      ' · บันทึกแล้ว ' + (sum?.people ?? 0) + ' คน · ' + baht.format((sum?.amount_satang ?? 0) / 100) + ' บาท';
    return line;
  });
  document.getElementById('advance-period-totals').replaceChildren(...rows);
}
let advancePeriods = [];
let expenseBalances = new Map();
function renderExpenseBalance() {
  const selected = staffExpenseForm.elements.employee.value;
  const total = expenseBalances.get(selected) ?? 0;
  document.getElementById('expense-balance').textContent = selected ?
    'ยอดรายการหักที่ยังไม่ครบ 1 ปี · ' + baht.format(total / 100) + ' บาท' : '';
}
async function loadStaffFinances(panel, keepDraft = false) {
  const isAdvance = panel === 'staff-advances';
  const form = isAdvance ? staffAdvanceForm : staffExpenseForm;
  const status = document.getElementById(panel + '-status');
  form.querySelector('button[type="submit"]').disabled = true;
  try {
    const selected = keepDraft ? form.elements.date.value : '';
    const date = selected && isAdvance ? selected + '-16' : selected;
    const query = new URLSearchParams({type:isAdvance ? 'advance' : 'expense'});
    if (date) query.set('date', date);
    const result = await fetch('/api/staging/staff-finances?' + query, {headers:requestHeaders()});
    if (!result.ok) throw new Error();
    const data = await result.json();
    financeReady = data.available;
    form.elements.date.value = isAdvance ? (date || data.today).slice(0,7) : date || data.today;
    financeRoster = data.people;
    if (isAdvance) {
      advancePlansAvailable = data.plansAvailable;
      const due = document.getElementById('advance-due');
      const lines = (data.due ?? []).map(row => {
        const item = document.createElement('div');
        const person = financeRoster.find(p => p.source === row.source && p.employee_code === row.employee_code);
        item.textContent = (person?.name || row.employee_code) + ' · ' + baht.format(row.due_satang / 100) + ' บาท';
        return item;
      });
      due.replaceChildren();
      if (lines.length) {
        const heading = document.createElement('h3');
        heading.textContent = 'ยอดตามแผนหักงวดนี้';
        due.append(heading,...lines);
      }
      const hasLegacy = financeRoster.some(person => person.source === 'legacy' && person.payroll_group === 'retail');
      document.getElementById('staff-finances-source').hidden = !hasLegacy;
      if (!keepDraft) {
        form.elements.source.value = hasLegacy ? 'legacy' : 'staging';
        renderAdvanceRows();
      }
      advancePeriods = data.totals;
      renderAdvanceTotals(financeReady ? advancePeriods : []);
    } else {
      const group = form.elements.group.value;
      const branch = form.elements.branch.value;
      const employee = form.elements.employee.value;
      financeOptions(form.elements.group, 'เลือกกลุ่ม', [...new Set(financeRoster.map(person => person.group))]
        .map(group => [group, financeLabels[group]]));
      expenseBalances = new Map(data.balances.map(row => [row.source + ':' + row.employee_code, row.amount_satang]));
      if (group && [...form.elements.group.options].some(option => option.value === group)) form.elements.group.value = group;
      refreshExpensePeople(true);
      if (branch && [...form.elements.branch.options].some(option => option.value === branch)) {
        form.elements.branch.value = branch;
        refreshExpensePeople();
      }
      if (employee && [...form.elements.employee.options].some(option => option.value === employee)) {
        form.elements.employee.value = employee;
      }
      renderExpenseBalance();
    }
    status.textContent = financeReady ? '' : 'ดูแบบฟอร์มได้ การบันทึกจะเปิดเมื่อฐานข้อมูลพร้อม';
    form.querySelector('button[type="submit"]').disabled = !financeReady;
  } catch {
    status.textContent = 'โหลดข้อมูลไม่ได้ กรุณากลับเมนูแล้วลองอีกครั้ง';
  }
}
staffExpenseForm.addEventListener('change', event => {
  const {group, branch, category, note} = staffExpenseForm.elements;
  if (event.target === group || event.target === branch) refreshExpensePeople(event.target === group);
  renderExpenseBalance();
  if (event.target === category) {
    document.getElementById('staff-expenses-note').hidden = category.value !== 'other';
    note.required = category.value === 'other';
  }
});
staffAdvanceForm.addEventListener('change', event => {
  if (event.target.name === 'source') {
    renderAdvanceRows();
    renderAdvanceTotals(financeReady ? advancePeriods : []);
  }
  if (event.target.name === 'date') void loadStaffFinances('staff-advances', true);
});
async function saveStaffFinance(form, panel, body) {
  const status = document.getElementById(panel + '-status');
  const button = form.querySelector('button[type="submit"]');
  const payload = JSON.stringify(body);
  const previous = financeBatches.get(panel);
  const batchId = previous?.payload === payload ? previous.batchId : crypto.randomUUID();
  financeBatches.set(panel, { payload, batchId });
  button.disabled = true;
  try {
    const result = await fetch('/api/staging/staff-finances', {method:'POST', headers:requestHeaders(),
      body:JSON.stringify({...body, batchId})});
    if (result.status === 400 && (await result.clone().json().catch(() => ({}))).error === 'invalid_advance_plan') {
      status.textContent = 'ตรวจยอดหักต่องวดและงวดแรก ยอดหักต้องไม่เกินยอดเบิก และงวดแรกต้องไม่ก่อนงวดที่เบิก';
      return;
    }
    if (result.status === 409) {
      status.textContent = 'มีพนักงานที่บันทึกยอดเบิกไว้แล้วในวันที่เลือก กรุณาตรวจรายการก่อนบันทึกใหม่';
      return;
    }
    if (!result.ok) throw new Error();
    financeBatches.delete(panel);
    if (panel === 'staff-advances') {
      renderAdvanceRows();
      await loadStaffFinances(panel, true);
    } else {
            await loadStaffFinances(panel, true);
form.elements.amount.value = '';
      form.elements.note.value = '';
    }
    status.textContent = 'บันทึกแล้ว ' + body.entries.length + ' รายการ';
  } catch {
    status.textContent = 'บันทึกไม่ได้ กรุณาตรวจรายการก่อนลองใหม่';
  } finally {
    button.disabled = !financeReady;
  }
}
staffExpenseForm.addEventListener('submit', event => {
  event.preventDefault();
  const {employee, category, note, amount, date} = staffExpenseForm.elements;
  const [source, employeeCode] = employee.value.split(':');
  if (!employeeCode) return;
  void saveStaffFinance(staffExpenseForm, 'staff-expenses', {type:'expense', category:category.value,
    note:category.value === 'other' ? note.value : '', date:date.value, entries:[{source, employeeCode, amount:amount.value}]});
});
staffAdvanceForm.addEventListener('submit', event => {
  event.preventDefault();
  const date = staffAdvanceForm.elements.date.value + '-16';
  const entries = advanceDraft().map(input => {
    const plan = input.parentElement.querySelector('details');
    const entry = {source:input.dataset.source, employeeCode:input.dataset.employeeCode, amount:input.value};
    if (plan.open && !plan.hidden) {
      entry.installment = plan.querySelector('[data-installment]').value;
      entry.firstMonth = plan.querySelector('[data-first-month]').value;
    }
    return entry;
  });
  if (!entries.length) {
    document.getElementById('staff-advances-status').textContent = 'กรอกยอดเบิกอย่างน้อยหนึ่งคน';
    return;
  }
  void saveStaffFinance(staffAdvanceForm, 'staff-advances', {type:'advance', date, entries});
});

const shiftAdminForm = document.getElementById('shift-admin-form');
const shiftEditor = document.getElementById('shift-month-editor');
const shiftGrid = document.getElementById('shift-month-rows');
const shiftCopy = document.getElementById('shift-copy-from');
const shiftSave = document.getElementById('shift-save-month');
let shiftEmployees = [];
let shiftBranches = [];
let shiftRows = [];
let shiftContext = null;
const shiftClock = new Intl.DateTimeFormat('en-GB', { timeZone:'Asia/Bangkok', hour:'2-digit', minute:'2-digit', hourCycle:'h23' });

function shiftRowValue(row) {
  const [kind, branchId, startTime, endTime] = row.fields.map(field => field.value);
  return { workDate:row.date, expectedId:row.id, kind, branchId, startTime, endTime, breakMinutes:60 };
}

function shiftDuration(startTime, endTime, breakMinutes = 60) {
  if (!startTime || !endTime) return null;
  const minutes = value => Number(value.slice(0,2)) * 60 + Number(value.slice(3));
  return (minutes(endTime) - minutes(startTime) + 1440) % 1440 - breakMinutes;
}
function showShiftDayWarning(row, net) {
  const message = net === null || net >= 480 ? '' : net > 0 ? 'ไม่ครบ 8 ชม.' : 'ตรวจเวลา';
  row.warning.textContent = message;
  row.warning.hidden = !message;
  row.element.toggleAttribute('data-warning', Boolean(message));
  row.element.setAttribute('aria-label', [row.dateLabel, message].filter(Boolean).join(' · '));
}

function updateShiftGrid() {
  let count = 0;
  for (const row of shiftRows) {
    if (!row.fields) continue;
    const kind = row.fields[0].value;
    row.off.checked = kind === 'off';
    row.element.toggleAttribute('data-off', row.off.checked);
    const value = shiftRowValue(row);
    const {startTime, endTime} = value;
    const changed = JSON.stringify(value) !== JSON.stringify(row.original) && (kind !== 'clear' || row.id);
    const breakMinutes = changed ? 60 : row.savedBreakMinutes;
    const net = shiftDuration(startTime, endTime, breakMinutes);
    row.state.textContent = kind === 'off' ? 'หยุด' : kind === 'shift' && net !== null ?
      startTime + '–' + endTime : row.element.hasAttribute('data-holiday') ? 'นักขัตฯ' : '—';
    showShiftDayWarning(row, kind === 'shift' ? net : null);
    row.duration.hidden = kind !== 'shift';
    row.duration.toggleAttribute('data-warning', net !== null && net < 480);
    row.duration.textContent = net === null ? 'พัก 60 นาที · เลือกเวลาเข้าและเวลาออก' :
      net <= 0 ? 'ตรวจเวลาเข้า–ออกอีกครั้ง กะต้องยาวกว่าเวลาพัก 60 นาที' :
      'พัก ' + breakMinutes + ' นาที · ทำงานสุทธิ ' + Math.floor(net / 60) + ' ชม. ' + (net % 60) + ' นาที' +
      (net < 480 ? ' · ยังไม่ครบ 8 ชั่วโมง' : '');
    row.fields[1].disabled = kind === 'clear';
    for (const field of row.fields.slice(2)) field.disabled = kind === 'off';
    row.element.toggleAttribute('data-changed', Boolean(changed));
    if (changed) count++;
  }
  shiftSave.disabled = !count;
  shiftSave.textContent = count ? 'บันทึกและประกาศ ' + count + ' วัน' : 'บันทึกและประกาศ';
  const chosen = shiftCopy.value;
  const options = shiftRows.filter(row => row.fields && row.fields[0].value !== 'clear').map(row =>
    new Option(formatThaiDate(row.date) + ' · ' + (row.fields[0].value === 'off' ? 'วันหยุด' :
      row.fields[2].value + '–' + row.fields[3].value), row.date));
  shiftCopy.replaceChildren(new Option('เลือกกะจากวันที่กรอกไว้', ''), ...options);
  if (options.some(option => option.value === chosen)) shiftCopy.value = chosen;
}

function renderMonthlyShifts(data, employee) {
  const branches = shiftBranches.filter(item => (item.branch_id === 'TEST-OFFICE') === (employee.payroll_group === 'office'));
  shiftRows = [];
  const editor = document.getElementById('shift-day-editor');
  const office = employee.payroll_group === 'office';
  editor.hidden = true;
  editor.replaceChildren();
  document.getElementById('shift-copy-controls').hidden = office;
  shiftSave.hidden = office;
  for (const {date, holiday, officeWorkday} of data.days) {
    const saved = data.shifts.filter(shift => shift.work_date === date);
    const element = document.createElement('button');
    element.type = 'button';
    element.className = 'shift-date';
    const dateLabel = formatThaiDate(date) + (holiday ? ' วันหยุดนักขัตฤกษ์' : '');
    element.setAttribute('aria-label', dateLabel);
    element.setAttribute('aria-pressed', 'false');
    const weekday = new Date(date).getUTCDay();
    element.toggleAttribute('data-weekend', weekday === 0 || weekday === 6);
    element.toggleAttribute('data-holiday', holiday);
    const state = document.createElement('small');
    state.textContent = holiday ? 'นักขัตฯ' : office ? (officeWorkday ? 'ทำงาน' : 'หยุด') : '—';
    const warning = document.createElement('small');
    warning.className = 'shift-date-warning';
    warning.hidden = true;
    element.append(String(Number(date.slice(8))), state, warning);
    const selected = document.createElement('input');
    selected.type = 'checkbox';
    const row = { date, dateLabel, id:saved[0]?.shift_id ?? null, element, selected, state, warning };
    shiftRows.push(row);
    const heading = document.createElement('h3');
    heading.textContent = formatThaiDate(date) + (holiday ? ' · วันหยุดนักขัตฤกษ์' : '');
    const controls = document.createElement('div');
    controls.className = 'field-grid';
    element.onclick = () => {
      for (const item of shiftRows) item.element.setAttribute('aria-pressed', String(item === row));
      editor.replaceChildren(heading, controls, ...(row.duration ? [row.duration] : []));
      const lastDateInWeek = shiftRows[Math.min(shiftRows.length - 1, shiftRows.indexOf(row) + (7 - weekday) % 7)];
      lastDateInWeek.element.after(editor);
      editor.hidden = false;
    };
    if (office || saved.length > 1) {
      controls.textContent = saved.length ? saved.map(shift => shift.kind === 'off' ? 'วันหยุด' :
        shiftClock.format(shift.starts_at * 1000) + '–' + shiftClock.format(shift.ends_at * 1000)).join(' / ') :
        officeWorkday ? '07:30–16:30 · พัก 60 นาที' : 'วันหยุด';
      const worked = saved.filter(shift => shift.kind === 'shift');
      if (saved.length) state.textContent = worked.length ? 'มีกะ' : 'หยุด';
      element.toggleAttribute('data-off', saved.length ? !worked.length : office && !officeWorkday && !holiday);
      const net = worked.length ? worked.reduce((total, shift) =>
        total + (shift.ends_at - shift.starts_at) / 60 - shift.break_minutes, 0) : null;
      showShiftDayWarning(row, net);
      continue;
    }
    const off = document.createElement('input');
    off.type = 'checkbox';
    row.off = off;
    for (const [control, caption] of [[off, 'วันหยุด'], [selected, 'เลือกเพื่อคัดลอกกะ']]) {
      const label = document.createElement('label');
      label.className = 'inline-check';
      label.append(control, caption);
      controls.append(label);
    }
    const kind = document.createElement('select');
    kind.append(new Option('ยังไม่จัด', 'clear'), new Option('กะทำงาน', 'shift'), new Option('วันหยุด', 'off'));
    kind.value = saved[0]?.kind ?? 'clear';
    off.onchange = () => {
      kind.value = off.checked ? 'off' : row.fields[2].value && row.fields[3].value ? 'shift' : 'clear';
      updateShiftGrid();
    };
    const branch = document.createElement('select');
    branch.append(...branches.map(item => new Option(item.name, item.branch_id)));
    branch.value = saved[0]?.branch_id ?? employee.home_branch_id;
    if (!branch.value && branches.length) branch.value = branches[0].branch_id;
    const startInput = document.createElement('select');
    startInput.append(new Option('เลือกเวลาเข้า', ''));
    for (let hour = 0; hour < 24; hour++) {
      const time = String(hour).padStart(2,'0') + ':00';
      startInput.append(new Option(time,time));
    }
    const endInput = document.createElement('input');
    endInput.type = 'time';
    const timeInputs = [startInput,endInput];
    row.duration = document.createElement('p');
    row.duration.className = 'shift-duration';
    row.duration.setAttribute('aria-live', 'polite');
    if (saved[0]?.kind === 'shift') {
      const start = shiftClock.format(saved[0].starts_at * 1000);
      if (!start.endsWith(':00')) startInput.append(new Option(start + ' (เดิม)',start));
      startInput.value = start;
      timeInputs[1].value = shiftClock.format(saved[0].ends_at * 1000);
    }
    row.savedBreakMinutes = saved[0]?.kind === 'shift' ? saved[0].break_minutes : 60;
    row.fields = [kind, branch, ...timeInputs];
    row.original = shiftRowValue(row);
    row.fields.forEach((field, index) => {
      field.setAttribute('aria-label', ['ประเภท', 'สาขา', 'เวลาเข้า', 'เวลาออก'][index] + ' ' + formatThaiDate(date));
      field.addEventListener('change', () => {
        if (index >= 2 && field.value && kind.value === 'clear') kind.value = 'shift';
        updateShiftGrid();
      });
      const label = document.createElement('label');
      label.append(['ประเภท', 'สาขา', 'เวลาเข้า', 'เวลาออก'][index], field);
      controls.append(label);
    });
  }
  const headings = ['จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.', 'อา.'].map(text => {
    const heading = document.createElement('span');
    heading.textContent = text;
    return heading;
  });
  const offset = (new Date(data.startDate).getUTCDay() + 6) % 7;
  shiftGrid.replaceChildren(...headings, ...Array.from({length:offset}, () => document.createElement('span')),
    ...shiftRows.map(row => row.element), editor);
  document.getElementById('shift-period-label').textContent = attendancePersonName(employee) + ' · ' +
    formatThaiDate(data.startDate) + ' ถึง ' + formatThaiDate(data.endDate) +
    (office ? ' · จันทร์–เสาร์ 07:30–16:30' : ' · เลือกวันในปฏิทินเพื่อจัดกะหรือกำหนดวันหยุด');
  shiftEditor.hidden = false;
  updateShiftGrid();
}

async function loadShiftAdmin() {
  const status = document.getElementById('shift-admin-status');
  const { employeeCode, month } = shiftAdminForm.elements;
  shiftEditor.hidden = true;
  shiftContext = null;
  status.textContent = 'กำลังโหลดพนักงานและสาขา…';
  try {
    const result = await fetch('/api/staging/staff-directory?purpose=shifts', { headers: requestHeaders() });
    if (!result.ok) throw new Error();
    const data = await result.json();
    shiftEmployees = [
      ...data.employees.filter(item => item.active && (item.role === 'STAFF' ||
        (data.canChangeAccess && item.role === 'MANAGER' && item.payroll_group === 'office')))
        .map(item => ({...item, source:'staging'})),
      ...data.legacyEmployees.filter(item => item.active).map(item => ({ ...item, source:'legacy',
        payroll_group:staffGroupKey(item.home_branch_id) === 'OFFICE' ? 'office' : 'retail',
        home_branch_id:'TEST-' + staffGroupKey(item.home_branch_id),
      })),
    ];
    shiftBranches = data.branches;
    const branch = shiftAdminForm.elements.shiftBranch;
    const branches = new Map(shiftEmployees.map(item => [item.home_branch_id, displayBranch(item.branch_name)]));
    branch.replaceChildren(new Option('เลือกสาขา', ''), ...Array.from(branches, ([id, name]) => new Option(name, id)));
    if (branches.size === 1) branch.value = branches.keys().next().value;
    branch.onchange = () => {
      employeeCode.replaceChildren(new Option('เลือกพนักงาน', ''), ...shiftEmployees
        .filter(item => item.home_branch_id === branch.value).map(item => new Option(
          [item.nickname || [item.first_name, item.last_name].filter(Boolean).join(' '),
            item.role === 'MANAGER' ? 'หัวหน้าออฟฟิศ' : '', item.staff_code || (item.source === 'legacy' ? item.employee_code : '')]
            .filter(Boolean).join(' · '), item.source + ':' + item.employee_code)));
      employeeCode.disabled = !branch.value;
    };
    branch.onchange();
    month.value = data.today.slice(0, 7);
    status.textContent = shiftEmployees.length ? '' : 'ยังไม่มีบัญชีพนักงานที่จัดตารางให้ได้';
  } catch {
    status.textContent = 'โหลดรายชื่อไม่ได้ กรุณากลับเมนูแล้วลองอีกครั้ง';
  }
}
async function openShiftMonth() {
  const status = document.getElementById('shift-admin-status');
  const params = new URLSearchParams(new FormData(shiftAdminForm));
  params.delete('shiftBranch');
  const employee = shiftEmployees.find(item => item.source + ':' + item.employee_code === params.get('employeeCode'));
  if (employee) {
    params.set('employeeCode', employee.employee_code);
    params.set('source', employee.source);
  }
  if (!employee) return;
  if (!shiftEditor.hidden && !shiftSave.disabled && !window.confirm('ตารางนี้มีการแก้ไข เปิดตารางใหม่โดยไม่บันทึกใช่ไหม?')) return;
  shiftEditor.hidden = true;
  shiftContext = null;
  status.textContent = 'กำลังโหลดตาราง…';
  try {
    const result = await fetch('/api/staging/monthly-shifts?' + params, { headers: requestHeaders() });
    if (!result.ok) throw new Error();
    shiftContext = { employee, month:params.get('month') };
    renderMonthlyShifts(await result.json(), employee);
    status.textContent = '';
  } catch {
    status.textContent = 'เปิดตารางไม่ได้ กรุณาลองใหม่';
  }
}
shiftAdminForm.addEventListener('submit', event => { event.preventDefault(); void openShiftMonth(); });
document.getElementById('shift-copy-apply').addEventListener('click', () => {
  const status = document.getElementById('shift-admin-status');
  const from = shiftRows.find(row => row.date === shiftCopy.value);
  const values = from?.fields.map(field => field.value);
  const selected = shiftRows.filter(row => row.fields && row.selected.checked && row !== from);
  if (!values || !selected.length) {
    status.textContent = 'เลือกแบบกะและติ๊กอย่างน้อยหนึ่งวันที่จะใส่กะ';
    return;
  }
  if (values[0] === 'shift' && !values[2].endsWith(':00')) {
    status.textContent = 'เลือกเวลาเข้าเป็นชั่วโมงตรงก่อนคัดลอกกะ';
    return;
  }
  for (const row of selected) for (const [index, value] of values.entries()) row.fields[index].value = value;
  status.textContent = 'ใส่กะให้ ' + selected.length + ' วันแล้ว ตรวจเวลาและกดบันทึก';
  updateShiftGrid();
});
shiftSave.addEventListener('click', async () => {
  if (!shiftContext) return;
  const status = document.getElementById('shift-admin-status');
  const changes = shiftRows.filter(row => row.element.hasAttribute('data-changed')).map(shiftRowValue);
  const invalid = changes.find(change => change.kind === 'shift' && !(shiftDuration(change.startTime, change.endTime) > 0));
  if (invalid) {
    status.textContent = 'ตรวจเวลาเข้า–ออกของวันที่ ' + formatThaiDate(invalid.workDate);
    return;
  }
  shiftSave.disabled = true;
  status.textContent = 'กำลังบันทึกตาราง…';
  try {
    const result = await fetch('/api/staging/monthly-shifts', {
      method:'POST', headers:requestHeaders(), body:JSON.stringify({ employeeCode:shiftContext.employee.employee_code, source:shiftContext.employee.source,
        month:shiftContext.month, changes }),
    });
    const data = await result.json();
    if (!result.ok) {
      status.textContent = data.error === 'shift_changed' ? 'ตารางเพิ่งถูกแก้จากอีกหน้าจอ กรุณาเปิดตารางใหม่' :
        data.error === 'shift_overlap' ? 'กะทับกัน กรุณาตรวจเวลาและกะข้ามวัน' :
        'กรุณาตรวจเวลาเข้า–ออกและเวลาพัก' + (data.workDate ? ' ของ ' + formatThaiDate(data.workDate) : '');
      return;
    }
    const params = new URLSearchParams({ employeeCode:shiftContext.employee.employee_code, source:shiftContext.employee.source, month:shiftContext.month });
    const fresh = await fetch('/api/staging/monthly-shifts?' + params, { headers:requestHeaders() });
    if (!fresh.ok) throw new Error();
    renderMonthlyShifts(await fresh.json(), shiftContext.employee);
    status.textContent = 'ประกาศตาราง ' + data.saved + ' วันแล้ว';
  } catch {
    status.textContent = 'ตรวจผลการบันทึกไม่ได้ กรุณาเปิดตารางใหม่เพื่อตรวจ';
  } finally {
    updateShiftGrid();
  }
});
async function loadMySchedule() {
  const button = myScheduleForm.querySelector('button');
  if (button.disabled) return;
  const status = document.getElementById('my-schedule-status');
  const list = document.getElementById('my-schedule-days');
  const detail = document.getElementById('my-schedule-day');
  const periodLabel = document.getElementById('my-schedule-period');
  button.disabled = true;
  list.replaceChildren();
  detail.textContent = '';
  periodLabel.textContent = '';
  status.textContent = 'กำลังโหลดตารางงาน…';
  try {
    const selected = myScheduleForm.elements.month.value;
    const result = await profileRead('my-schedule' + (selected ? '?month=' + encodeURIComponent(selected) : ''));
    if (!result.ok) throw new Error();
    const { month, period, days, source, allowed } = await result.json();
    const picker = myScheduleForm.elements.month;
    picker.replaceChildren(...allowed.map((value, index) =>
      new Option(uiText(index ? 'รอบก่อนหน้า' : 'รอบปัจจุบัน') + ' · ' + value, value)));
    picker.value = month;
    periodLabel.textContent = formatThaiDate(period.startDate) + ' ถึง ' + formatThaiDate(period.endDate);
    status.textContent = {
      office_default: 'กะประจำออฟฟิศ · วันอาทิตย์ที่เข้าพิเศษต้องจัดกะเพิ่มเติม',
      unpublished: 'ยังไม่มีตารางงานที่ประกาศสำหรับรอบนี้',
      calendar_unavailable: 'ข้อมูลวันหยุดบริษัทของรอบนี้ยังไม่ครบ',
      approved_leave: 'มีใบลาที่อนุมัติแล้วในรอบนี้',
      published: 'แสดงกะที่ประกาศแล้ว · วันที่ยังไม่มีประกาศอาจแสดงกะประจำออฟฟิศ',
    }[source];
    if (days.length) {
      const byDate = new Map(days.map(day => [day.workDate, day]));
      list.append(buildDateGrid(period.startDate, period.endDate, 'ปฏิทินตารางงานตามรอบ', (date, number) => {
        const day = byDate.get(date);
        const label = {
          standard: day.startTime + '–' + day.endTime,
          holiday: 'หยุดบริษัท',
          sunday: 'ยังไม่มีกะ',
          off: 'วันหยุดตามตาราง',
          leave: 'ลาอนุมัติแล้ว',
          unpublished: 'รอประกาศ',
          published: day.shifts ? day.shifts.length + ' กะ' : '',
        }[day.kind];
        const tile = document.createElement('button');
        tile.type = 'button';
        tile.className = day.kind === 'standard' ? 'menu-tile' : 'checkout';
        tile.textContent = number + '/' + Number(date.slice(5, 7));
        const time = document.createElement('small');
        time.textContent = label;
        tile.append(time);
        tile.setAttribute('aria-label', formatThaiDate(date) + ' · ' + label);
        tile.onclick = () => {
          const shift = day.kind === 'standard' ? label + ' น. · พัก ' + day.breakMinutes + ' นาที' : label;
          const times = day.kind === 'published' ? day.shifts.map(item =>
            formatThaiTime(item.startsAt) + ' ถึง ' + formatThaiTime(item.endsAt) +
            ' · พัก ' + item.breakMinutes + ' นาที · ' + item.branch).join(' / ') : shift;
          detail.textContent = formatThaiDate(date) + ' · ' + times;
        };
        return tile;
      }));
    }
  } catch {
    status.textContent = 'โหลดตารางงานไม่ได้ กรุณาลองอีกครั้ง';
  } finally {
    button.disabled = false;
  }
}
myScheduleForm.addEventListener('submit', event => {
  event.preventDefault();
  void loadMySchedule();
});
const calendarForm = document.getElementById('attendance-calendar-form');
const exportForm = document.getElementById('attendance-export-form');
exportForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = exportForm.querySelector('button');
  const status = document.getElementById('attendance-export-status');
  const params = new URLSearchParams(new FormData(exportForm));
  button.disabled = true;
  status.textContent = 'กำลังเตรียมไฟล์…';
  try {
    const result = await fetch('/api/staging/team-attendance-export?' + params.toString(), { headers: requestHeaders() });
    if (!result.ok) throw new Error();
    const url = URL.createObjectURL(await result.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = 'attendance-' + params.get('group') + '-' + params.get('month') + '.xlsx';
    exportForm.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    status.textContent = 'ส่งไฟล์ไปยังรายการดาวน์โหลดแล้ว';
  } catch {
    status.textContent = 'ส่งออกไม่ได้ กรุณาตรวจรอบและสิทธิ์แล้วลองอีกครั้ง';
  } finally {
    button.disabled = false;
  }
});
function buildDateGrid(startDate, endDate, label, renderDay) {
  const table = document.createElement('table');
  table.className = 'attendance-calendar';
  table.setAttribute('aria-label', label);
  const header = table.createTHead().insertRow();
  for (const label of ['จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.', 'อา.']) {
    const cell = document.createElement('th');
    cell.scope = 'col';
    cell.textContent = label;
    header.append(cell);
  }
  const body = table.createTBody();
  const date = new Date(startDate + 'T00:00:00Z');
  let row = body.insertRow();
  for (let i = 0; i < (date.getUTCDay() + 6) % 7; i++) row.insertCell();
  while (date.toISOString().slice(0, 10) <= endDate) {
    if (row.cells.length === 7) row = body.insertRow();
    row.insertCell().append(renderDay(date.toISOString().slice(0, 10), date.getUTCDate()));
    date.setUTCDate(date.getUTCDate() + 1);
  }
  return table;
}

function attendancePersonName(person) {
  return person.nickname || [person.first_name, person.last_name].filter(Boolean).join(' ') || attendanceDisplayCode(person) || 'พนักงาน';
}

function attendanceDisplayCode(person) {
  return person.staff_code || (person.employee_code.startsWith('TEST-APP-') ? '' : person.employee_code);
}

function overviewTime(value, legacy) {
  if (!value) return null;
  const time = new Date(legacy && /T[0-9:.]+$/.test(value) ? value + '+07:00' : value);
  return Number.isFinite(time.getTime()) ? time : null;
}

function renderPersonCalendars(period, people, daily, legacy) {
  const byPerson = new Map();
  for (const row of daily) {
    if (!byPerson.has(row.employee_code)) byPerson.set(row.employee_code, new Map());
    const checkIn = overviewTime(row.checkIn, legacy);
    const checkOut = overviewTime(row.checkOut, legacy);
    // Same visual estimate as the original calendar, never actual payroll OT.
    const ot = checkIn && checkOut ? Math.max(0, Math.round((checkOut - checkIn) / 60000) - 540) : 0;
    byPerson.get(row.employee_code).set(row.work_date, { checkIn, checkOut, ot, leave: row.leave, workMultiplier:row.workMultiplier });
  }
  const today = formatThaiDate(new Date());
  document.getElementById('attendance-calendar').replaceChildren(...people.map(person => {
    const days = byPerson.get(person.employee_code) ?? new Map();
    const name = attendancePersonName(person);
    const card = document.createElement('details');
    card.className = 'attendance-person';
    card.open = true;
    const heading = document.createElement('summary');
    heading.textContent = name;
    const identity = document.createElement('small');
    identity.textContent = [attendanceDisplayCode(person), person.position, displayBranch(person.branch_name)].filter(Boolean).join(' · ');
    heading.append(identity);
    const stats = document.createElement('div');
    stats.className = 'attendance-summary-cards';
    const values = [...days.values()];
    const otHours = values.reduce((sum, day) => sum + day.ot, 0) / 60;
    for (const [label, value] of [['มาสาย', '—'], ['OT โดยประมาณ (ชม.)', values.some(day => day.checkIn && day.checkOut)
      ? otHours.toFixed(2) : '—'], ['ขาดงาน', '—'], ['ลา', legacy ? '—' : values.filter(day => day.leave).length]]) {
      const stat = document.createElement('div');
      const metric = document.createElement('b');
      metric.textContent = value;
      const caption = document.createElement('small');
      caption.textContent = label;
      stat.append(metric, caption);
      stats.append(stat);
    }
    const grid = document.createElement('div');
    grid.className = 'calendar-scroll';
    const dayDetail = document.createElement('div');
    dayDetail.setAttribute('aria-live', 'polite');
    dayDetail.hidden = true;
    let dayRequest;
    grid.append(buildDateGrid(period.startDate, period.endDate, 'ปฏิทิน ' + name, (date, number) => {
      const day = days.get(date);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'menu-tile';
      button.textContent = number;
      button.setAttribute('aria-label', name + ' · ' + formatThaiDate(date));
      if (formatThaiDate(date) === today) button.dataset.today = '';
      if (day) {
        button.dataset.state = day.leave ? 'leave' : day.checkIn && day.checkOut ? 'present' : 'missing';
        const lines = day.leave ? ['ลา'] : [
          day.checkIn ? 'เข้า ' + thaiClock.format(day.checkIn) : 'ไม่มีเวลาเข้า',
          day.checkOut ? 'ออก ' + thaiClock.format(day.checkOut) : 'ไม่มีเวลาออก',
          day.workMultiplier === 2 ? 'ค่าแรงวันหยุด ×2' : '',
          day.ot > 0 ? 'OT~ ' + Math.floor(day.ot / 60) + ' ชม. ' + (day.ot % 60) + ' นาที' : '',
        ];
        for (const line of lines.filter(Boolean)) {
          const text = document.createElement('small');
          text.textContent = line;
          button.append(text);
        }
      }
      button.onclick = () => {
        dayRequest?.abort();
        dayRequest = new AbortController();
        void loadCalendarDay(date, person.employee_code, dayDetail, dayRequest.signal);
      };
      return button;
    }));
    card.append(heading, stats, grid, dayDetail);
    return card;
  }));
}

async function loadAttendanceCalendar() {
  const filters = calendarForm.elements;
  const status = document.getElementById('attendance-calendar-status');
  const periodLabel = document.getElementById('attendance-calendar-period');
  const button = calendarForm.querySelector('button');
  if (button.disabled) return;
  button.disabled = true;
  for (const input of [filters.source, filters.group, filters.branch, filters.employee, filters.month, filters.legacyMonth]) input.disabled = true;
  document.getElementById('attendance-calendar').replaceChildren();
  periodLabel.textContent = '';
  status.textContent = 'กำลังโหลดปฏิทิน…';
  try {
    const legacy = filters.source.value === 'legacy';
    const value = legacy ? filters.legacyMonth.value : filters.month.value;
    const params = new URLSearchParams({ source: filters.source.value, brand: filters.group.value,
      branch: filters.branch.value, employee: filters.employee.value });
    if (value) params.set('month', value);
    const result = await fetch('/api/staging/team-attendance-people?' + params, {headers: requestHeaders()});
    if (!result.ok) throw new Error();
    const { branches, branch, people, employee, period, periods, daily } = await result.json();
    if (legacy) {
      filters.legacyMonth.replaceChildren(...periods.map(item => new Option(
        new Intl.DateTimeFormat('th-TH-u-ca-buddhist', {month:'long',year:'numeric',timeZone:'UTC'})
          .format(new Date(item.month + '-01T00:00:00Z')), item.month)));
      filters.legacyMonth.value = period.month;
    } else {
      filters.month.value = period.month;
    }
    periodLabel.textContent = formatThaiDate(period.startDate) + ' ถึง ' + formatThaiDate(period.endDate);
    filters.branch.replaceChildren(...branches.map(item => new Option(displayBranch(item.branch_name), item.branch_id)));
    filters.branch.value = branch;
    filters.employee.replaceChildren(new Option('ทุกคน', ''), ...people.map(person =>
      new Option([attendancePersonName(person), attendanceDisplayCode(person)].filter(Boolean).join(' · '), person.employee_code)));
    filters.employee.value = employee;
    const shown = employee ? people.filter(person => person.employee_code === employee) : people;
    status.textContent = shown.length ? shown.length + ' คน · OT~ คือค่าประมาณจากเวลาเข้าแรกและออกสุดท้าย หักพัก 1 ชม. และเวลาปกติ 8 ชม.'
      : 'ไม่มีพนักงานในกลุ่มและสาขาที่เลือก';
    renderPersonCalendars(period, shown, daily, legacy);
  } catch {
    status.textContent = 'โหลดปฏิทินไม่ได้ กรุณาลองอีกครั้ง';
  } finally {
    button.disabled = false;
    for (const input of [filters.source, filters.group, filters.branch, filters.employee, filters.month, filters.legacyMonth]) input.disabled = false;
  }
}
function setAttendanceFiltersVisible() {
  const { source, group } = calendarForm.elements;
  const legacy = source.value === 'legacy';
  const managers = group.querySelector('option[value="retail-managers"]');
  if ((!legacy || !group.dataset.owner) && group.value === managers.value) group.value = 'pikmee';
  managers.hidden = managers.disabled = !legacy || !group.dataset.owner;
  document.getElementById('attendance-branch-field').hidden = ['office','retail-managers'].includes(group.value);
  document.getElementById('attendance-month').hidden = legacy;
  document.getElementById('attendance-legacy-period').hidden = !legacy;
}

calendarForm.addEventListener('change', event => {
  const { group, legacyMonth, month, source, branch, employee } = calendarForm.elements;
  if (![source, group, branch, employee, legacyMonth, month].includes(event.target)) return;
  if ([source, group, branch].includes(event.target)) employee.value = '';
  if ([source, group].includes(event.target)) branch.replaceChildren();
  if (event.target === group) month.value = '';
  setAttendanceFiltersVisible();
  void loadAttendanceCalendar();
});
calendarForm.addEventListener('submit', event => {
  event.preventDefault();
  void loadAttendanceCalendar();
});
async function loadCalendarDay(day, employeeCode, detail, signal) {
  const source = calendarForm.elements.source.value;
  const groupFilter = calendarForm.elements.group.value;
  const legacy = source === 'legacy';
  const heading = document.createElement('h4');
  heading.textContent = formatThaiDate(day);
  const message = document.createElement('p');
  message.textContent = 'กำลังโหลดเวลาเข้า–ออก…';
  detail.replaceChildren(heading, message);
  detail.hidden = false;
  heading.scrollIntoView({ block: 'nearest' });
  try {
    const params = new URLSearchParams(legacy ? { source, brand: groupFilter } : { group: groupFilter === 'office' ? 'office' : 'retail' });
    params.set('employee', employeeCode);
    params.set('date', day);
    const result = await fetch('/api/staging/team-attendance?' + params, { headers: requestHeaders(), signal });
    if (!result.ok) throw new Error();
    const { events } = await result.json();
    if (signal.aborted) return;
    if (!events.length) {
      message.textContent = 'ไม่มีรายการลงเวลาวันนี้';
      return;
    }
    const rows = document.createElement('ul');
    for (const event of events) {
      const row = document.createElement('li');
      const label = event.action === 'LEAVE' ? 'ลาอนุมัติแล้ว' : archiveActionLabel(event.action);
      const time = event.recorded_at ? (legacy ? archiveFieldValue('วันเวลา', event.recorded_at) :
        formatThaiTime(event.recorded_at)) : '';
      row.textContent = [label, time, event.branch_name,
        event.approved_adjustment ? 'อนุมัติแก้เวลาแล้ว' :
          event.approved_correction ? 'พนักงานแจ้งเวลาและอนุมัติแล้ว' : ''].filter(Boolean).join(' · ');
      rows.append(row);
    }
    message.replaceWith(rows);
  } catch {
    if (!signal.aborted) message.textContent = 'โหลดรายการไม่ได้ ลองกดวันที่อีกครั้ง';
  }
}
async function loadAttendanceHistory() {
  const label = document.getElementById('history-status');
  const list = document.getElementById('history-events');
  const button = historyForm.querySelector('button');
  button.disabled = true;
  label.textContent = 'กำลังโหลดประวัติ…';
  list.replaceChildren();
  try {
    const selected = historyForm.elements.date.value;
    const result = await profileRead('attendance-history' + (selected ? '?date=' + encodeURIComponent(selected) : ''));
    if (!result.ok) throw new Error();
    const { period, events, leaves } = await result.json();
    const count = events.length + leaves.length;
    label.textContent = formatThaiDate(period.startDate) + ' ถึง ' + formatThaiDate(period.endDate) +
      ' · ' + (count ? count + ' รายการ' : 'ไม่มีรายการ');
    const leaveItems = leaves.map(leave => {
      const item = document.createElement('li');
      item.textContent = 'ลาอนุมัติแล้ว · ' + formatThaiDate(leave.start_date) + ' ถึง ' + formatThaiDate(leave.end_date);
      return item;
    });
    list.replaceChildren(...leaveItems, ...events.map(event => {
      const item = document.createElement('li');
      item.textContent = 'วันทำงาน ' + formatThaiDate(event.work_date) + ' · ' + (event.action === 'CHECK_IN' ? 'เข้า ' : 'ออก ') +
        formatThaiTime(event.recorded_at) + ' · ' + event.branch_name + (event.approved_adjustment ? ' · อนุมัติแก้เวลาแล้ว' : '');
      return item;
    }));
  } catch {
    label.textContent = 'โหลดประวัติไม่ได้ กรุณาลองอีกครั้ง';
  } finally {
    button.disabled = false;
  }
}
historyForm.addEventListener('submit', event => {
  event.preventDefault();
  void loadAttendanceHistory();
});

async function loadLegacyRoster() {
  const status = document.getElementById('legacy-roster-status');
  const branch = document.getElementById('legacy-roster-branch');
  const list = document.getElementById('legacy-roster-list');
  status.textContent = 'กำลังโหลดรายชื่อจากไฟล์เดิม…';
  list.replaceChildren();
  branch.disabled = true;
  branch.onchange = null;
  try {
    const result = await fetch('/api/staging/legacy-roster-preview', { headers: requestHeaders() });
    if (!result.ok) throw new Error();
    const { employees } = await result.json();
    const branches = new Map(employees.map(person => [person.home_branch_id, person.branch_name]));
    branch.replaceChildren(new Option('ทุกสาขา', ''), ...Array.from(branches, ([id, name]) => new Option(name, id)));
    branch.onchange = () => {
      const selected = employees.filter(person => !branch.value || person.home_branch_id === branch.value);
      status.textContent = selected.length + ' จาก ' + employees.length + ' คนในไฟล์เดิม';
      list.replaceChildren(...selected.map(person => {
        const row = document.createElement('li');
        row.textContent = [person.employee_code, [person.first_name, person.last_name].filter(Boolean).join(' '),
          person.nickname, person.branch_name, person.active ? 'ใช้งาน' : 'ปิดใช้งาน'].filter(Boolean).join(' · ');
        return row;
      }));
    };
    branch.disabled = false;
    branch.onchange();
  } catch {
    status.textContent = 'เปิดรายชื่อไม่ได้ กรุณาตรวจบัญชี LINE แล้วลองอีกครั้ง';
  }
}

function managementMenuGroups(role) {
  return role === 'OWNER' ? managerPages.concat(ownerPages) : managerPages.map(([label, pages]) =>
    [label, pages.filter(([, panel]) => panel !== 'attendance-export')]);
}

async function loadCompanyNotices() {
  const list = document.getElementById('company-notice-list');
  list.textContent = 'กำลังโหลดประกาศ…';
  const result = await fetch('/api/staging/company-notices',{headers:requestHeaders()});
  if (!result.ok) throw new Error('company_notices_unavailable');
  const {notices} = await result.json();
  const dateLabel = new Intl.DateTimeFormat('th-TH-u-ca-buddhist-nu-latn',
    {weekday:'short',day:'numeric',month:'short',timeZone:'Asia/Bangkok'});
  list.replaceChildren(...notices.map(({title,lines = [],dates,topics,source}) => {
    const section = document.createElement('details');
    section.className = 'company-notice';
    const heading = document.createElement('summary');
    heading.textContent = title;
    const body = document.createElement('div');
    body.className = 'company-notice-body';
    section.append(heading,body);
    if (dates) {
      const datesList = document.createElement('ul');
      datesList.className = 'notice-dates';
      for (const [date,name] of dates) {
        const row = document.createElement('li');
        const time = document.createElement('time');
        time.dateTime = date;
        time.textContent = dateLabel.format(new Date(date+'T00:00:00+07:00'));
        const label = document.createElement('span');
        label.textContent = name;
        row.append(time,label);
        datesList.append(row);
      }
      body.append(datesList);
    }
    for (const [label,description] of topics ?? []) {
      const topic = document.createElement('section');
      topic.className = 'notice-topic';
      const title = document.createElement('h3');
      title.textContent = label;
      const text = document.createElement('p');
      text.textContent = description;
      topic.append(title,text);
      body.append(topic);
    }
    for (const line of lines) {
      const paragraph = document.createElement('p');
      paragraph.textContent = line;
      body.append(paragraph);
    }
    if (source) {
      const link = document.createElement('a');
      link.href = source;
      link.textContent = 'ข้อมูลอ้างอิงจากกระทรวงแรงงาน';
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      body.append(link);
    }
    return section;
  }));
}

function configureOwnerViews(employee, canManageStaff, canPreviewRoster) {
  const switcher = document.getElementById('owner-view-switcher');
  switcher.hidden = employee.role !== 'OWNER' || !canManageStaff;
  if (switcher.hidden) return;
  const select = document.getElementById('owner-view-select');
  if (!select.options) return;
  const hint = document.getElementById('owner-view-hint');
  const preview = document.getElementById('owner-view-preview');
  const menu = document.getElementById('hr-menu');
  const templates = new Map(managementMenuGroups('MANAGER').flatMap(([, pages]) =>
    pages.map(([name,panel]) => [panel,{name,node:document.getElementById(panel).cloneNode(true)}])));
  const button = (text, click) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.textContent = text;
    item.onclick = click;
    return item;
  };
  const card = title => {
    const section = document.createElement('section');
    section.className = 'card';
    const heading = document.createElement('h2');
    heading.textContent = title;
    section.append(heading);
    return section;
  };
  select.value = 'owner';
  select.onchange = () => {
    renderHrMenu(employee,canManageStaff,canPreviewRoster);
    const role = select.value;
    preview.replaceChildren();
    hint.hidden = preview.hidden = role === 'owner';
    menu.hidden = role !== 'owner';
    if (role === 'owner') return;
    const manager = role === 'office' || role === 'retail';
    const office = role === 'office' || role === 'staff-office';
    const summary = select.selectedOptions[0].textContent;
    let checkedIn = false;
    let onBreak = false;
    let completedBreak = false;
    let notice = '';
    function clockAction(action) {
      if (action === 'in') {
        checkedIn = true;
        completedBreak = false;
        notice = 'ตัวอย่าง: เช็กอินสำเร็จ 🍊';
      } else {
        checkedIn = false;
        onBreak = false;
        notice = 'ตัวอย่าง: เช็กเอาต์สำเร็จ เดินทางกลับปลอดภัย 🌿';
      }
      showClock();
    }
    function showClock() {
      const panel = card('ลงเวลาเข้า–ออก');
      const subtitle = document.createElement('p');
      subtitle.textContent = summary;
      const actions = document.createElement('div');
      actions.className = 'actions clock-actions';
      const message = document.createElement('p');
      message.setAttribute('role','status');
      message.textContent = notice;
      actions.append(button(uiText('เช็กอิน'), () => clockAction('in')),button(uiText('เช็กเอาต์'), () => clockAction('out')));
      const location = document.createElement('p');
      location.className = 'hint';
      location.textContent = office ? 'เปิด GPS ภายในรัศมี 50 เมตรจากหมุดออฟฟิศ และถ่ายเซลฟี่ทั้งตอนเข้าและออก'
        : manager ? 'ลงเวลาได้ตามจุดตรวจงาน ระบบแสดงสาขาหน้าร้านที่ใกล้ที่สุดเมื่อเปิดตำแหน่ง'
        : 'เปิด GPS และถ่ายเซลฟี่ที่สาขาที่ได้รับมอบหมาย ทั้งตอนเข้าและออก';
      let breakPanel;
      if (office) {
        breakPanel = card('เวลาพักออฟฟิศ');
        const breakHint = document.createElement('p');
        breakHint.className = 'hint';
        breakHint.textContent = onBreak ? 'เวลาพัก 60 นาที · ตัวอย่าง'
          : completedBreak ? 'บันทึกเวลากลับจากพักแล้ว' : 'พักได้ 1 ชั่วโมงหลังเช็กอิน';
        const breakButton = button(onBreak ? 'กลับจากพัก' : 'เริ่มพัก', () => {
          completedBreak = onBreak;
          onBreak = !onBreak;
          showClock();
        });
        breakButton.disabled = !checkedIn || completedBreak;
        breakPanel.append(breakHint, breakButton);
      }
      const personal = document.createElement('div');
      personal.className = 'actions';
      personal.append(button(uiText('ข้อมูลของฉัน'), () => window.open(onboardingOnly ? '/preview/staff-profile' : '/preview/profile','_blank','noopener')));
      if (manager) personal.append(button('HR Admin Center',showManagerMenu));
      panel.append(subtitle,location,actions,message);
      if (breakPanel) panel.append(breakPanel);
      panel.append(personal);
      preview.replaceChildren(panel);
    }
    function showManagerMenu() {
      const panel = card('HR Admin Center');
      const subtitle = document.createElement('p');
      subtitle.textContent = summary;
      panel.append(subtitle);
      for (const [label,pages] of managementMenuGroups('MANAGER')) {
        const group = document.createElement('section');
        group.className = 'menu-group';
        const heading = document.createElement('h3');
        heading.textContent = uiText(label);
        const grid = document.createElement('div');
        grid.className = 'actions';
        for (const [name,id] of pages) {
          const tile = button(uiText(name), () => {
            const detail = templates.get(id).node.cloneNode(true);
            detail.hidden = false;
            detail.inert = true;
            detail.removeAttribute('id');
            for (const element of detail.querySelectorAll('[id]')) element.removeAttribute('id');
            if (id === 'team-attendance') {
              const filter = detail.querySelector('[name="group"]');
              if (filter) {
                for (const option of Array.from(filter.options)) {
                  if ((option.value === 'office') !== (role === 'office')) option.remove();
                }
              }
            }
            const controls = card('ตัวอย่าง · ' + uiText(templates.get(id).name));
            controls.append(button('กลับหน้า Admin Center',showManagerMenu));
            preview.replaceChildren(controls,detail);
          });
          tile.className = 'menu-tile';
          grid.append(tile);
        }
        group.append(heading,grid);
        panel.append(group);
      }
      panel.append(button('กลับหน้าลงเวลา',showClock));
      preview.replaceChildren(panel);
    }
    showClock();
  };
}

function renderHrMenu(employee, canManageStaff, canPreviewRoster) {
  const groups = canManageStaff ? managementMenuGroups(employee.role) : [];
  const manager = employee.role === 'MANAGER' && canManageStaff;
  if (canPreviewRoster && employee.role !== 'OWNER' && !manager) groups.push(['ตรวจข้อมูลเดิม', [
    ['รายชื่อพนักงานชุดเดิม', 'legacy-roster-preview', 'ทุกสาขาในไฟล์เดิม'],
  ]]);
  const menu = document.getElementById('hr-menu');
  const managerPersonal = document.getElementById('manager-personal');
  const profilePage = document.getElementById('my-profile');
  const hasPersonal = employee.role === 'STAFF' || manager;
  const links = document.getElementById('hr-links');
  const detail = document.getElementById('hr-detail');
  const title = document.getElementById('hr-menu-title');
  const scope = document.getElementById('hr-menu-scope');
  const back = document.getElementById('hr-menu-back');
  const adminPanels = ['company-notices', 'staff-directory', 'application-review', 'checkout-review', 'legacy-roster-preview', 'team-attendance', 'attendance-export', 'shift-admin', 'leave-review', 'staff-expenses', 'staff-advances', 'profile-review']
    .map(id => document.getElementById(id));
  const homeTitle = canManageStaff ? 'HR Admin Center' : 'ศูนย์พนักงาน';
  const officeExport = exportForm.querySelector('option[value="office"]');
  officeExport.disabled = officeExport.hidden = employee.role !== 'OWNER';
  if (officeExport.disabled) exportForm.elements.group.value = 'retail';
  calendarForm.elements.group.dataset.owner = employee.role === 'OWNER' ? '1' : '';
  for (const option of calendarForm.elements.group.options) {
    const group = option.value === 'office' ? 'office' : 'retail';
    option.disabled = option.hidden = employee.role !== 'OWNER' && employee.payroll_group !== group;
  }
  calendarForm.elements.group.value = employee.payroll_group === 'office' ? 'office' : 'pikmee';
  const canReviewLegacy = employee.role === 'OWNER' && canPreviewRoster;
  document.getElementById('attendance-export-source').hidden = !canReviewLegacy;
  exportForm.elements.source.value = canReviewLegacy ? 'legacy' : 'staging';
  document.getElementById('attendance-source').hidden = !canPreviewRoster;
  calendarForm.elements.source.value = canPreviewRoster ? 'legacy' : 'staging';
  setAttendanceFiltersVisible();
  scope.hidden = !canManageStaff;
  scope.textContent = employee.role === 'OWNER'
    ? 'เจ้าของ · ดูพนักงานทุกคนในออฟฟิศ พิคมี และคาโด้ทุกสาขา'
    : canManageStaff ? (employee.payroll_group === 'office' ? 'หัวหน้าออฟฟิศ · ดูเฉพาะออฟฟิศ' : 'หัวหน้าหน้าร้าน · ดูเฉพาะพิคมีและคาโด้') : '';
  const showCenter = () => {
    title.textContent = homeTitle;
    back.hidden = true;
    links.hidden = false;
    detail.hidden = true;
    if (canManageStaff) adminPanels.forEach(panel => { panel.hidden = true; });
  };
  back.onclick = () => { showCenter(); title.focus(); };
  title.tabIndex = -1;
  showCenter();
  const makeTile = ([name, panel, note]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'menu-tile';
    button.textContent = uiText(name);
    if (note) {
      const description = document.createElement('small');
      description.textContent = panel ? note : 'กำลังพัฒนา · ' + note;
      button.append(description);
    }
    button.onclick = async () => {
      if (panel === 'profile-preview') {
        window.location.assign('/preview/profile');
        return;
      }
      const target = panel ? document.getElementById(panel) : detail;
      if (!panel) {
        document.getElementById('hr-detail-title').textContent = name;
        document.getElementById('hr-detail-note').textContent = note;
      }
      if (canManageStaff) {
        links.hidden = true;
        back.hidden = false;
      }
      target.hidden = false;
      target.scrollIntoView({block: 'start'});
      if (panel === 'attendance-history') void loadAttendanceHistory();
      if (panel === 'my-schedule') void loadMySchedule();
      if (panel === 'staff-expenses' || panel === 'staff-advances') void loadStaffFinances(panel);
      if (panel === 'shift-admin') void loadShiftAdmin();
      if (panel === 'my-leave' || panel === 'leave-review') void loadLeave(panel === 'leave-review');
      if (panel === 'team-attendance') {
        void loadAttendanceCalendar();
      }
      if (panel === 'profile-review') void loadProfileReview();
      if (panel === 'staff-directory' && !loadStaff.disabled) void loadStaffDirectory();
      if (panel === 'legacy-roster-preview') void loadLegacyRoster();
      try {
        if (panel === 'company-notices') await loadCompanyNotices();
        if (panel === 'application-review') await loadApplicationReview();
        if (panel === 'checkout-review') await loadCheckoutReview();
      } catch {
        status.textContent = 'โหลดรายการไม่ได้ กรุณากลับหน้า Admin Center แล้วลองใหม่';
      } finally {
        if (canManageStaff && !links.hidden) target.hidden = true;
      }
    };
    return button;
  };
  links.replaceChildren(...groups.map(([label, pages]) => {
    const group = document.createElement('section');
    group.className = 'menu-group';
    const heading = document.createElement('h3');
    heading.textContent = uiText(label);
    const grid = document.createElement('div');
    grid.className = 'actions';
    grid.append(...pages.filter(([, panel]) => panel !== 'test-attendance' ||
      employee.home_branch_id.startsWith('TEST-')).map(makeTile));
    group.append(heading, grid);
    return group;
  }));
  menu.hidden = manager || groups.length === 0 || !employee.employee_code.startsWith('TEST-');
  managerPersonal.hidden = !manager;
  if (hasPersonal) {
    const showPersonal = () => {
      menu.hidden = profilePage.hidden = true;
      attendance.hidden = false;
      adminPanels.forEach(item => { item.hidden = true; });
      attendance.scrollIntoView({block:'start'});
    };
    document.getElementById('manager-history').onclick = () => {
      menu.hidden = attendance.hidden = true;
      myScheduleForm.elements.month.value = '';
      showPersonalInformation(onboardingOnly);
      profilePage.scrollIntoView({block:'start'});
    };
    document.getElementById('profile-back').onclick = showPersonal;
    document.getElementById('manager-admin').onclick = () => {
      if (!manager) return;
      attendance.hidden = profilePage.hidden = true;
      menu.hidden = false;
      showCenter();
      menu.scrollIntoView({block:'start'});
      title.focus();
    };
    managerPersonal.onclick = showPersonal;
  }
}
const staffBranch = document.getElementById('staff-branch');
const staffSource = document.getElementById('staff-source');
const staffSearch = document.getElementById('staff-search');
const staffActive = document.getElementById('staff-active');
const staffFilters = document.getElementById('staff-filters');
const staffList = document.getElementById('staff-list');
const staffStatus = document.getElementById('staff-status');
const loadStaff = document.getElementById('load-staff');
let staff = [];
let legacyStaff = [];
let canChangeStaffAccess = false;
let canManageEmployment = false;
let staffManagementBranches = [];
let staffReasons = [];
let staffToday = '';
let openStaffCode = '';
let staffLoaded = false;

function selectStaffSource() {
  const dataset = staffSource.value === 'legacy' ? legacyStaff : staff;
  const branches = new Map(dataset.map(person => [staffGroupKey(person.home_branch_id), displayBranch(person.branch_name)]));
  if (branches.has('OFFICE')) branches.set('OFFICE', 'ออฟฟิศ');
  const selected = staffBranch.value;
  staffBranch.replaceChildren(new Option('ทุกสาขา', ''), ...Array.from(branches,
    ([id, name]) => new Option(name, id)));
  if (branches.has(selected)) staffBranch.value = selected;
  const nav = document.getElementById('staff-branch-nav');
  nav.hidden = !branches.size;
  nav.replaceChildren(...[['','ทุกสาขา'], ...branches].map(([id,label]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.branch = id;
    button.textContent = label;
    button.onclick = () => { staffBranch.value = id; renderStaffList(); };
    return button;
  }));
  renderStaffList();
}

function staffSearchText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase();
}

function displayBranch(value) {
  return String(value ?? '').replace(/^พิคมี(?=\\s|$)/, 'PIKMEE').replace(/^คาโด้?(?=\\s|$)/, 'CADO');
}

function archiveFieldValue(label, value) {
  if (typeof value !== 'string') return value;
  if (label === 'สาขา' || label === 'สาขาที่สมัคร') return displayBranch(value);
  if (label === 'เบอร์โทร') {
    const digits = value.replace(/[^0-9+]/g,'').replace(/^[+]66(?=[0-9]{9}$)/,'0');
    if (/^[0-9]{10}$/.test(digits)) return digits.slice(0,3)+'-'+digits.slice(3,6)+'-'+digits.slice(6);
  }
  if (['วันเกิด', 'วันเริ่มงาน', 'วันหมดอายุ'].includes(label) && /^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T00:00:00)?$/.test(value)) {
    if (label === 'วันเกิด') {
      const date = value.slice(0, 10);
      const today = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Bangkok'}).format(new Date());
      const age = Number(today.slice(0,4)) - Number(date.slice(0,4)) - Number(today.slice(5) < date.slice(5));
      const birthday = date.slice(8,10)+'/'+date.slice(5,7)+'/'+(Number(date.slice(0,4))+543)+' พ.ศ.';
      return age >= 0 && Number.isFinite(Date.parse(date)) ? birthday + ' · ' + age + ' ปี' : birthday;
    }
    return formatThaiDate(value.slice(0, 10));
  }
  if (label === 'วันเวลา' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:[.][0-9]+)?$/.test(value)) {
    return formatThaiTime(value + '+07:00');
  }
  return value;
}

function staffFields(entries, grouped = false) {
  const fields = document.createElement('dl');
  if (grouped) fields.className = 'staff-fields';
  for (const [label, value] of entries) {
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = uiText(label);
    description.textContent = value === '' || value == null ? '—' : archiveFieldValue(label, value);
    if (grouped) {
      const row = document.createElement('div');
      row.className = 'staff-field';
      row.append(term, description);
      fields.append(row);
    } else {
      fields.append(term, description);
    }
  }
  return fields;
}

function archiveActionLabel(value) {
  const action = String(value ?? '').toUpperCase().replaceAll('_', '');
  return { CHECKIN: 'เช็กอิน', CHECKOUT: 'เช็กเอาต์', IN: 'เช็กอิน', OUT: 'เช็กเอาต์' }[action] || value;
}

function archivePeriodLabel({ startDate, endDate }) {
  const dateLabel = value => value.slice(8, 10) + '/' + value.slice(5, 7) + '/' + value.slice(0, 4);
  return dateLabel(startDate) + '–' + dateLabel(endDate);
}

function legacyAttendancePanel(employeeCode) {
  const panel = document.createElement('details');
  const heading = document.createElement('summary');
  heading.textContent = 'ประวัติเข้างานตามรอบเดิม';
  const content = document.createElement('div');
  content.className = 'legacy-attendance';
  const label = document.createElement('label');
  label.textContent = 'รอบจากระบบเดิม';
  label.hidden = true;
  const picker = document.createElement('select');
  label.append(picker);
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = 'ลองโหลดอีกครั้ง';
  retry.hidden = true;
  const results = document.createElement('div');
  results.className = 'calendar-scroll';
  content.append(label, status, retry, results);
  panel.append(heading, content);
  async function load(month = '') {
    picker.disabled = true;
    retry.hidden = true;
    results.replaceChildren();
    status.textContent = 'กำลังโหลดประวัติเข้างาน…';
    try {
      const params = new URLSearchParams({ code: employeeCode });
      if (month) params.set('month', month);
      const result = await fetch('/api/staging/legacy-attendance-history?' + params, { headers: requestHeaders() });
      if (!result.ok) throw new Error();
      const { periods, period, events } = await result.json();
      picker.replaceChildren(...periods.map(item => new Option(
        archivePeriodLabel(item) + ' · ' + item.events + ' รายการ', item.month)));
      picker.value = period.month;
      label.hidden = false;
      status.textContent = events.length ? events.length + ' รายการ' : 'ไม่มีรายการในรอบนี้';
      if (!events.length) return;
      const table = document.createElement('table');
      table.setAttribute('aria-label', heading.textContent);
      const headers = table.createTHead().insertRow();
      for (const title of ['วันและเวลา', 'รายการ', 'สาขา', 'รูป']) {
        const cell = document.createElement('th');
        cell.scope = 'col';
        cell.textContent = title;
        headers.append(cell);
      }
      const body = table.createTBody();
      for (const event of events) {
        const row = body.insertRow();
        const recorded = row.insertCell();
        recorded.textContent = archiveFieldValue('วันเวลา', event.recordedAt) || event.workDate;
        if (event.recordedAt && event.workDate && !event.recordedAt.startsWith(event.workDate)) {
          const workDate = document.createElement('small');
          workDate.textContent = 'วันทำงาน ' + formatThaiDate(event.workDate);
          recorded.append(document.createElement('br'), workDate);
        }
        row.insertCell().textContent = (archiveActionLabel(event.action) || '—') +
          (event.approved_correction ? ' · อนุมัติแก้เวลาแล้ว' : '');
        row.insertCell().textContent = event.branch || '—';
        const photo = row.insertCell();
        if (!event.url) {
          photo.textContent = '—';
        } else {
          const link = document.createElement('a');
          link.href = event.url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = 'ดูรูป';
          link.setAttribute('aria-label', 'ดูรูป ' + recorded.textContent);
          photo.append(link);
        }
      }
      results.append(table);
    } catch {
      status.textContent = 'โหลดประวัติเข้างานไม่ได้';
      retry.hidden = false;
    } finally {
      picker.disabled = false;
    }
  }
  panel.addEventListener('toggle', () => { if (panel.open) void load(); }, { once: true });
  picker.addEventListener('change', () => void load(picker.value));
  retry.addEventListener('click', () => void load(picker.value));
  return panel;
}

function employmentActions(person, legacy) {
  const office = staffGroupKey(person.home_branch_id) === 'OFFICE';
  const panel = document.createElement('div');
  panel.className = 'staff-management';
  const title = document.createElement('h3');
  title.textContent = 'จัดการพนักงาน';
  panel.append(title);
  if (person.resignation) {
    panel.append(staffFields([['วันที่ลาออก', formatThaiDate(person.resignation.start_date)],
      ['เหตุผล', person.resignation.reason], ['หมายเหตุ', person.resignation.note || '—']], true));
    return panel;
  }
  if (person.temporary) panel.append(staffFields([
    ['ย้ายชั่วคราวไป', person.temporary.branch_name],
    ['ระยะเวลา', formatThaiDate(person.temporary.start_date) + ' – ' + formatThaiDate(person.temporary.end_date)],
  ], true));
  if (person.permanent) panel.append(staffFields([
    ['สาขาประจำ', person.permanent.branch_name],
    ['มีผลวันที่', formatThaiDate(person.permanent.start_date)],
  ], true));
  if (person.scheduledPermanent) panel.append(staffFields([
    ['กำหนดย้ายถาวร', person.scheduledPermanent.branch_name],
    ['วันที่มีผล', formatThaiDate(person.scheduledPermanent.start_date)],
  ], true));
  if (!canManageEmployment) {
    const message = document.createElement('p');
    message.textContent = 'ขณะนี้ดูข้อมูลได้ การย้ายสาขาและบันทึกลาออกจะเปิดเมื่อฐานข้อมูลพร้อม';
    panel.append(message);
    return panel;
  }
  const form = document.createElement('form');
  const field = (caption, input) => {
    const label = document.createElement('label');
    label.append(caption, input);
    form.append(label);
    return label;
  };
  const kind = document.createElement('select');
  if (!office) {
    kind.append(new Option('เลือกการจัดการ', ''), new Option('ย้ายสาขาชั่วคราว', 'temporary'),
      new Option('ย้ายสาขาถาวร', 'permanent'));
    if (!person.active) {
      kind.options[1].disabled = true;
      kind.options[2].disabled = true;
    }
  }
  kind.append(new Option('บันทึกลาออกและปิดสิทธิ์', 'resignation'));
  kind.required = true;
  field('การจัดการ', kind);
  const branch = document.createElement('select');
  branch.append(new Option('เลือกสาขาปลายทาง', ''), ...staffManagementBranches.map(
    item => new Option(item.name, item.branch_id)));
  const branchField = field('สาขาปลายทาง', branch);
  const start = document.createElement('input');
  const end = document.createElement('input');
  start.type = end.type = 'date';
  const startCaption = document.createElement('span');
  const startField = field(startCaption, start);
  const endField = field('ถึงวันที่ (รวมวันสุดท้าย)', end);
  const reason = document.createElement('select');
  reason.append(new Option('เลือกเหตุผลลาออก', ''), ...staffReasons.map(value => new Option(value, value)));
  const reasonField = field('เหตุผลลาออก', reason);
  const note = document.createElement('textarea');
  note.maxLength = 500;
  note.rows = 2;
  const noteField = field('หมายเหตุ', note);
  const submit = document.createElement('button');
  submit.textContent = 'บันทึก';
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  form.append(submit, status);
  const refresh = () => {
    const temporary = kind.value === 'temporary';
    const resigning = kind.value === 'resignation';
    branchField.hidden = branch.disabled = !kind.value || resigning;
    startField.hidden = start.disabled = !kind.value;
    endField.hidden = end.disabled = !temporary;
    reasonField.hidden = reason.disabled = !resigning;
    noteField.hidden = !kind.value;
    submit.hidden = !kind.value;
    branch.required = !branch.disabled;
    start.required = !start.disabled;
    end.required = temporary;
    reason.required = resigning;
    note.required = resigning && reason.value === 'อื่น ๆ';
    startCaption.textContent = resigning ? 'วันที่ลาออก' : 'วันที่มีผล';
    start.min = temporary ? staffToday : '';
    start.max = resigning ? staffToday : '';
    end.min = start.value || staffToday;
  };
  kind.onchange = () => { start.value = staffToday; end.value = ''; refresh(); };
  reason.onchange = start.onchange = refresh;
  refresh();
  form.onsubmit = async event => {
    event.preventDefault();
    if (kind.value === 'resignation' &&
      !window.confirm('บันทึกลาออกและปิดสิทธิ์ HR for All ของพนักงานคนนี้ใช่ไหม?')) return;
    submit.disabled = true;
    status.textContent = 'กำลังบันทึก…';
    try {
      const result = await fetch('/api/staging/staff-change', {
        method: 'POST', headers: { ...requestHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ employeeCode: person.employee_code, source: legacy ? 'legacy' : 'staging',
          kind: kind.value, branchId: branch.value, startDate: start.value,
          endDate: end.value, reason: reason.value, note: note.value }),
      });
      if (result.status === 409) {
        status.textContent = 'บันทึกไม่ได้ กรุณาตรวจรายการย้ายที่ซ้อนกัน สถานะบัญชี หรือกะที่ยังไม่ได้ลงเวลาออก';
        return;
      }
      if (!result.ok) throw new Error();
      openStaffCode = person.employee_code;
      staffBranch.value = '';
      staffActive.value = '';
      await loadStaffDirectory();
      staffStatus.textContent = 'บันทึกการจัดการพนักงานแล้ว';
    } catch {
      status.textContent = 'บันทึกไม่ได้ กรุณาตรวจข้อมูลและลองใหม่';
    } finally {
      submit.disabled = false;
    }
  };
  panel.append(form);
  return panel;
}

function staffGroupKey(value) {
  const id = value.replace(/^TEST-/, '');
  return id === 'HQ' ? 'OFFICE' : id;
}

function renderStaffList() {
  for (const button of document.querySelectorAll('#staff-branch-nav button')) {
    button.setAttribute('aria-pressed', String(button.dataset.branch === staffBranch.value));
  }
  const legacy = staffSource.value === 'legacy';
  const dataset = legacy ? legacyStaff : staff;
  const terms = staffSearchText(staffSearch.value).trim().split(/\\s+/).filter(Boolean);
  const visible = dataset.filter(person => {
    const haystack = staffSearchText([person.staff_code, person.employee_code, person.first_name, person.last_name, person.nickname].join(' '));
    return (!staffBranch.value || staffGroupKey(person.home_branch_id) === staffBranch.value) &&
      (!staffActive.value || String(person.active) === staffActive.value) &&
      terms.every(term => haystack.includes(term));
  });
  staffStatus.textContent = visible.length ? 'พบ ' + visible.length + ' จาก ' + dataset.length + ' คน' :
    dataset.length ? 'ไม่พบพนักงานตามตัวกรอง' : 'ไม่มีพนักงานในรายการ';
  const groups = new Map();
  const order = new Map(staffManagementBranches.map((branch, index) => [staffGroupKey(branch.branch_id), index]));
  for (const person of visible) {
    const row = document.createElement('li');
    const key = staffGroupKey(person.home_branch_id);
    if (!groups.has(key)) groups.set(key, { name: key === 'OFFICE' ? 'ออฟฟิศ' : displayBranch(person.branch_name), people: [] });
    groups.get(key).people.push(row);
    const name = [person.first_name, person.last_name].filter(Boolean).join(' ');
    const profile = document.createElement('details');
    const summary = document.createElement('summary');
    summary.className = 'staff-summary';
    const identity = document.createElement('span');
    const fullName = document.createElement('strong');
    fullName.className = 'staff-name';
    fullName.textContent = name ? name + (person.nickname ? ' (' + person.nickname + ')' : '') : person.staff_code || person.employee_code;
    const activeLabel = !legacy && person.active && person.role === 'MANAGER' && person.payroll_group === 'office'
      ? 'หัวหน้าออฟฟิศ' : person.resignation ? 'ลาออกแล้ว' :
      legacy ? (person.active ? 'ใช้งาน' : 'ปิดใช้งาน') : (person.active ? 'เปิดสิทธิ์' : 'ปิดสิทธิ์');
    const meta = document.createElement('span');
    meta.className = 'staff-meta';
    if (name) {
      const code = document.createElement('span');
      code.className = 'staff-code';
      code.textContent = person.staff_code || person.employee_code;
      meta.append(code);
    }
    const state = document.createElement('span');
    state.className = 'staff-state';
    state.textContent = activeLabel;
    if (!person.active) state.dataset.inactive = '';
    meta.append(state);
    if (person.temporary && !person.resignation) {
      const transfer = document.createElement('span');
      transfer.className = 'staff-state';
      transfer.dataset.transfer = '';
      transfer.textContent = 'ย้ายชั่วคราว';
      meta.append(transfer);
    }
    identity.append(fullName, meta);
    summary.append(identity);
    const body = document.createElement('div');
    body.className = 'staff-profile';
    profile.append(summary, body);

    if (!legacy || !canChangeStaffAccess) {
      const details = document.createElement('div');
      const status = document.createElement('p');
      status.setAttribute('role','status');
      body.append(details,status);
      let loaded = false;
      let loading = false;
      profile.addEventListener('toggle', async () => {
        if (!profile.open || loading || loaded) return;
        loading = true;
        status.textContent = 'กำลังโหลดข้อมูลพนักงาน…';
        const query = '?code=' + encodeURIComponent(person.employee_code) + (legacy ? '&source=legacy' : '');
        try {
          const result = await fetch('/api/staging/staff-detail' + query,{headers:requestHeaders()});
          if (!result.ok) throw new Error();
          const {profile:data,canOpenDocument} = await result.json();
          const titles = {nickname:'ชื่อเล่น',branch_name:'สาขา',mobile:'เบอร์โทร',contact_address:'ที่อยู่ที่ติดต่อได้',
            birth_date:'วันเกิด',gender:'เพศ',nationality:'สัญชาติ',
            current_address:'ที่อยู่ปัจจุบัน',registered_address:'ที่อยู่ตามทะเบียนบ้าน',bank_name:'ธนาคาร',
            bank_account_no:'เลขบัญชี',identity_number:'เลขเอกสาร'};
          const labels = {man:'ชาย',woman:'หญิง',another:'LGBTQ',thai:'ไทย',lao:'ลาว',myanmar:'พม่า'};
          const rows = [['ชื่อ-นามสกุล',[data.first_name,data.last_name].filter(Boolean).join(' ')],
            ...Object.entries(titles).filter(([field]) => Object.hasOwn(data,field)).map(([field,label]) =>
              [label,field === 'gender' || field === 'nationality' ? labels[data[field]] || data[field] || '—' : data[field] || '—'])];
          if (canChangeStaffAccess && key === 'OFFICE') rows.push(['เวลางาน','จันทร์–เสาร์ 07:30–16:30 น.']);
          rows.push([(data.document_type === 'passport' ? 'หนังสือเดินทาง' : data.document_type === 'id_card' ? 'บัตรประชาชน' : 'เอกสาร (บัตรประชาชน/พาสปอร์ต)'),
            data.document_present ? '✓ มี' : '✕ ไม่มี']);
          details.replaceChildren(staffFields(rows,true));
          if (canOpenDocument) {
            const open = document.createElement('button');
            open.type = 'button';
            open.textContent = 'เปิดเอกสาร';
            open.onclick = async () => {
              const destination = window.open('about:blank','_blank');
              if (!destination) {status.textContent = 'กรุณาอนุญาตให้เปิดหน้าต่างเอกสาร'; return;}
              destination.opener = null;
              try {
                const file = await fetch('/api/staging/staff-document'+query,{headers:requestHeaders()});
                if (!file.ok) throw new Error();
                const url = URL.createObjectURL(await file.blob());
                destination.location.href = url;
                setTimeout(() => URL.revokeObjectURL(url),120000);
              } catch {destination.close(); status.textContent = 'เปิดเอกสารไม่ได้ กรุณาลองใหม่';}
            };
            details.append(open);
          }
          loaded = true;
          status.textContent = '';
        } catch {
          status.textContent = 'โหลดรายละเอียดไม่ได้ กรุณาปิดแล้วเปิดรายการอีกครั้ง';
        } finally {loading = false;}
      });
    }
    if (legacy && canChangeStaffAccess) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'ลองโหลดรายละเอียดอีกครั้ง';
      button.hidden = true;
      const archive = document.createElement('div');
      archive.className = 'staff-archive';
      const status = document.createElement('p');
      status.setAttribute('role', 'status');
      let loaded = false;
      const openArchive = async () => {
        if (button.disabled || loaded) return;
        button.disabled = true;
        button.hidden = true;
        status.textContent = 'กำลังโหลดแฟ้มพนักงาน…';
        try {
          const result = await fetch('/api/staging/legacy-employee-record?code=' + encodeURIComponent(person.employee_code),
            { headers: requestHeaders() });
          if (!result.ok) throw new Error();
          const { sections } = await result.json();
          const profileSections = sections.map(({ title, rows }) => {
            const group = document.createElement('section');
            const label = document.createElement('h3');
            label.textContent = title + (rows.length ? ' (' + rows.length + ')' : '');
            group.append(label);
            for (const row of rows) {
              group.append(staffFields(Object.entries(row), true));
            }
            if (!rows.length) {
              const empty = document.createElement('p');
              empty.textContent = 'ไม่มีข้อมูลในไฟล์เดิม';
              group.append(empty);
            }
            return group;
          });
          archive.replaceChildren(...profileSections, legacyAttendancePanel(person.employee_code));
          loaded = true;
          status.textContent = '';
        } catch {
          status.textContent = 'เปิดแฟ้มข้อมูลเดิมไม่ได้ในขณะนี้';
          button.hidden = false;
        } finally {
          button.disabled = false;
        }
      };
      button.addEventListener('click', openArchive);
      profile.addEventListener('toggle', () => { if (profile.open) void openArchive(); });
      body.append(status, button, archive);
    }
    if (canChangeStaffAccess && (legacy || person.role === 'STAFF')) body.append(employmentActions(person, legacy));
    row.append(profile);
    if (!legacy && canChangeStaffAccess && person.role === 'STAFF' && !person.resignation) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = person.active ? 'ปิดสิทธิ์' : 'เปิดสิทธิ์';
      button.onclick = async () => {
        if (!window.confirm(button.textContent + 'ของ ' + (name || person.employee_code) + ' ใช่ไหม?')) return;
        button.disabled = true;
        try {
          const result = await fetch('/api/staging/staff-access', {
            method: 'POST', headers: { ...requestHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ employeeCode: person.employee_code, active: !person.active }),
          });
          if (!result.ok) throw new Error();
          await loadStaffDirectory();
        } catch {
          staffStatus.textContent = 'บันทึกไม่ได้ กรุณาตรวจสถานะบัญชีและรายการลงเวลาที่ค้างอยู่';
        } finally {
          button.disabled = false;
        }
      };
      body.append(button);
    }
    if (person.employee_code === openStaffCode) profile.open = true;
  }
  const orderedGroups = [...groups].sort(([a], [b]) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity));
  staffList.replaceChildren(...orderedGroups.map(([key, { name, people }]) => {
    const group = document.createElement('li');
    group.className = 'staff-branch';
    const brand = key.startsWith('P ') ? 'pikmee' : key.startsWith('C ') ? 'cado' : 'office';
    group.dataset.brand = brand;
    const heading = document.createElement('h3');
    const count = document.createElement('small');
    count.textContent = people.length + ' คน';
    heading.append(({ office: '🏢 ', pikmee: '🛍️ ', cado: '🥑 ' })[brand] + (name || key), count);
    const list = document.createElement('ul');
    list.append(...people);
    group.append(heading, list);
    return group;
  }));
  openStaffCode = '';
}

staffBranch.addEventListener('change', renderStaffList);
staffSearch.addEventListener('input', renderStaffList);
staffActive.addEventListener('change', renderStaffList);
staffSource.addEventListener('change', selectStaffSource);
async function loadStaffDirectory() {
  loadStaff.disabled = true;
  loadStaff.hidden = true;
  staffStatus.textContent = 'กำลังโหลดรายชื่อ…';
  try {
    const result = await fetch('/api/staging/staff-directory', { headers: requestHeaders() });
    if (!result.ok) throw new Error();
    const data = await result.json();
    canChangeStaffAccess = data.canChangeAccess === true;
    canManageEmployment = data.canManageEmployment === true;
    staffManagementBranches = data.branches;
    staffReasons = data.staffResignationReasons;
    staffToday = data.today;
    staff = data.employees;
    legacyStaff = data.legacyEmployees;
    if (!staffLoaded || !legacyStaff.length) staffSource.value = legacyStaff.length ? 'legacy' : 'staging';
    staffLoaded = true;
    document.getElementById('staff-source-filter').hidden = !legacyStaff.length;
    staffFilters.hidden = false;
    selectStaffSource();
  } catch {
    staff = [];
    legacyStaff = [];
    staffList.replaceChildren();
    staffFilters.hidden = true;
    document.getElementById('staff-source-filter').hidden = true;
    staffStatus.textContent = 'โหลดรายชื่อไม่ได้ กรุณาตรวจบัญชี LINE แล้วลองใหม่';
    loadStaff.hidden = false;
  } finally {
    loadStaff.disabled = false;
  }
}
loadStaff.addEventListener('click', loadStaffDirectory);
let missedCheckIn = null;
const missedDialog = document.getElementById('missed-checkout-dialog');
const manualHome = manual.parentElement;
missedDialog.addEventListener('cancel',event => event.preventDefault());
function showMissedCheckout(value, focus = false) {
  missedCheckIn = value;
  document.getElementById('missed-checkout-date').textContent = value ? 'ระบุเวลาออกจริงของกะวันที่ ' + formatThaiDate(value.work_date) : '';
  if (value) {
    manual.hidden = false;
    if (focus && !missedDialog.open) { missedDialog.append(manual); missedDialog.showModal(); }
  } else if (missedDialog.open) {
    missedDialog.close();
    manualHome.insertBefore(manual,missedDialog);
  }
}
manual.hidden = true;
manual.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = manual.querySelector('button');
  const feedback = document.getElementById('manual-checkout-status');
  feedback.textContent = '';
  submit.disabled = true;
  try {
    const result = await fetch('/api/staging/checkout-request', {
      method: 'POST', headers: requestHeaders(),
      body: JSON.stringify({checkInId:missedCheckIn?.event_id,checkoutTime:manual.elements.time.value,reason:manual.elements.reason.value}),
    });
    const data = await result.json();
    const outcomes = {PENDING:'ส่งแล้ว รอหัวหน้าตรวจ', APPROVED:'คำขอนี้อนุมัติแล้ว', REJECTED:'คำขอนี้ถูกปฏิเสธ'};
    feedback.textContent = result.ok ? outcomes[data.decision] : 'ส่งคำขอไม่ได้ ตรวจเวลาออกและเหตุผลอีกครั้ง';
    if (result.ok) {
      manual.reset();
      if (missedCheckIn) { showMissedCheckout(null); manual.hidden = true; }
      document.getElementById('clock-status').textContent = outcomes[data.decision];
    }
  } catch {
    feedback.textContent = 'ส่งคำขอไม่สำเร็จ กรุณาลองอีกครั้ง';
  } finally {
    submit.disabled = false;
  }
});

function checkoutRequestCard(row, decide) {
  const card = document.createElement('article');
  card.className = 'card';
  const name = row.nickname || [row.first_name, row.last_name].filter(Boolean).join(' ') || row.employee_code;
  const title = document.createElement('h3');
  const code = row.staff_code || (row.employee_code.startsWith('TEST-APP-') ? '' : row.employee_code);
  title.textContent = [name.startsWith('TEST-APP-') ? 'พนักงาน' : name, code !== name ? code : ''].filter(Boolean).join(' · ');
  const states = { PENDING: 'รอตรวจ', APPROVED: 'อนุมัติแล้ว', REJECTED: 'ปฏิเสธแล้ว' };
  const correction = Boolean(row.adjustment_id);
  const fields = [['สถานะ', states[row.decision]], ['สาขา', row.branch_name]];
  if (correction) {
    fields.push(['วันทำงาน', formatThaiDate(row.work_date)], ['ข้อมูลเวลา', row.source === 'legacy' ? 'ระบบเดิม' : 'HR for All']);
    if (row.check_in_at) fields.push(['เวลาเข้าที่ขอแก้', formatThaiTime(row.check_in_at)]);
    if (row.check_out_at) fields.push(['เวลาออกที่ขอแก้', formatThaiTime(row.check_out_at)]);
  } else {
    fields.push(['เวลาเข้าที่ระบบบันทึก', row.check_in_at ? formatThaiTime(row.check_in_at) : ''],
      ['เวลาออกที่พนักงานแจ้ง', formatThaiTime(row.requested_checkout_at)]);
  }
  fields.push(['เหตุผล', row.reason]);
  card.append(title, staffFields(fields));
  if (row.decision === 'APPROVED') {
    const note = document.createElement('p');
    note.textContent = correction ? 'ในรายงานจะแสดงว่า “อนุมัติแก้เวลาแล้ว”' :
      'ในรายงานจะแสดงว่า “พนักงานแจ้งเวลาและอนุมัติแล้ว”';
    card.append(note);
  }
  if (row.decision === 'PENDING' && row.canReview !== false) {
    const actions = document.createElement('div');
    actions.className = 'actions';
    for (const [decision, label] of [['APPROVED', correction ? 'อนุมัติแก้เวลา' : 'อนุมัติเวลาออก'], ['REJECTED', 'ปฏิเสธคำขอ']]) {
      const control = document.createElement('button');
      control.type = 'button';
      control.textContent = label;
      if (decision === 'REJECTED') control.className = 'checkout';
      control.onclick = () => decide(decision, label, actions);
      actions.append(control);
    }
    card.append(actions);
  }
  return card;
}

async function loadCheckoutReview() {
  const result = await fetch('/api/staging/attendance-adjustments', { headers: requestHeaders() });
  if (!result.ok) throw new Error();
  const { requests, targets, canReview, available } = await result.json();
  document.getElementById('attendance-adjustment-form-panel').hidden = !available;
  document.getElementById('attendance-adjustment-unavailable').hidden = available;
  const field = adjustmentForm.elements.employee;
  const selected = field.value;
  const targetField = document.getElementById('attendance-adjustment-target');
  targetField.hidden = !canReview;
  field.required = canReview;
  field.replaceChildren(new Option('เลือกพนักงาน', ''), ...targets.map(person => new Option(
    attendancePersonName(person) + ' · ' + person.employee_code + ' · ' + person.branch_name +
    (person.source === 'legacy' ? ' (ระบบเดิม)' : ' (HR for All)'),
    JSON.stringify([person.source, person.employee_code]))));
  if ([...field.options].some(option => option.value === selected)) field.value = selected;
  let oldRequests = [];
  if (canReview) {
    const old = await fetch('/api/staging/checkout-review', { headers: requestHeaders() });
    if (old.ok) oldRequests = (await old.json()).requests;
  }
  const feedback = document.getElementById('checkout-review-status');
  review.hidden = false;
  const combined = [...requests, ...oldRequests];
  const pending = combined.filter(row => row.decision === 'PENDING');
  reviewList.replaceChildren(...pending.map(row => checkoutRequestCard(row, async (decision, label, actions) => {
    if (!window.confirm(label + 'นี้?')) return;
    const controls = [...actions.querySelectorAll('button')];
    controls.forEach(control => { control.disabled = true; });
    try {
      const changed = await fetch(row.adjustment_id ? '/api/staging/attendance-adjustments/review' : '/api/staging/checkout-review', {
        method: 'POST', headers: requestHeaders(), body: JSON.stringify({ id: row.adjustment_id ?? row.check_in_id, decision }),
      });
      if (changed.ok) await loadCheckoutReview();
      feedback.textContent = changed.ok ? 'บันทึกผลตรวจแล้ว' : 'บันทึกผลไม่ได้ อาจมีการลงเวลาแล้ว';
    } catch {
      feedback.textContent = 'เชื่อมต่อไม่ได้ กรุณาลองอีกครั้ง';
    } finally {
      controls.forEach(control => { control.disabled = false; });
    }
  })));
    if (!pending.length) reviewList.textContent = 'ไม่มีคำขอใหม่';
  const history = document.getElementById('checkout-history-list');
  const decided = combined.filter(row => row.decision !== 'PENDING');
  history.replaceChildren(...decided.map(row => checkoutRequestCard(row)));
  if (!decided.length) history.textContent = 'ยังไม่มีประวัติคำขอ';
}
const adjustmentForm = document.getElementById('attendance-adjustment-form');
adjustmentForm.addEventListener('submit', async event => {
  event.preventDefault();
  const fields = adjustmentForm.elements;
  const button = adjustmentForm.querySelector('button');
  const feedback = document.getElementById('attendance-adjustment-status');
  button.disabled = true;
  try {
    const [source, employeeCode] = fields.employee.value ? JSON.parse(fields.employee.value) : [];
    const result = await fetch('/api/staging/attendance-adjustments', {
      method: 'POST', headers: requestHeaders(), body: JSON.stringify({
        source, employeeCode, workDate: fields.workDate.value, checkIn: fields.checkIn.value,
        checkOut: fields.checkOut.value, reason: fields.reason.value,
      }),
    });
    const payload = await result.json();
    if (!result.ok) {
      feedback.textContent = payload.error === 'adjustment_already_pending' ? 'มีคำขอของวันทำงานนี้รอตรวจอยู่แล้ว' :
        'ส่งไม่ได้ กรุณาตรวจวันทำงาน เวลาเข้า–ออก และเหตุผล';
      return;
    }
    adjustmentForm.reset();
    feedback.textContent = 'ส่งคำขอแล้ว รออนุมัติ';
    await loadCheckoutReview();
  } catch {
    feedback.textContent = 'เชื่อมต่อไม่ได้ กรุณาลองอีกครั้ง';
  } finally {
    button.disabled = false;
  }
});
const reminder = document.getElementById('checkout-reminder');
let reminderTimer;
let dismissedCheckIn;
let openCheckIn;
let serverClock;

function setOpenCheckIn(value) {
  clearTimeout(reminderTimer);
  openCheckIn = value;
  manual.hidden = !missedCheckIn && (managerClock || staffRegistrationPhase || !value);
  reminder.hidden = true;
  if (((managerClock || staffRegistrationPhase) && !officeClock) || !openCheckIn || !serverClock) return;
  const elapsed = serverClock.now + (performance.now() - serverClock.started) - Date.parse(openCheckIn);
  if (!Number.isFinite(elapsed)) return;
  const remaining = 11 * 3600000 - elapsed;
  if (remaining <= 0) {
    manual.hidden = false;
    reminder.hidden = dismissedCheckIn === openCheckIn;
  } else reminderTimer = setTimeout(() => setOpenCheckIn(openCheckIn), remaining);
}

document.getElementById('still-working').onclick = () => {
  dismissedCheckIn = openCheckIn;
  setOpenCheckIn(openCheckIn);
};
const capture = document.getElementById('capture');
const preview = document.getElementById('selfie-preview');
const take = document.getElementById('take-selfie');
const photoStatus = document.getElementById('photo-status');
document.getElementById('cancel-selfie').onclick = () => capture.close();
let detectorPromise;

function getFaceDetector() {
  detectorPromise ||= import('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/+esm')
    .then(async ({ FilesetResolver, FaceDetector }) => {
      const vision = await FilesetResolver.forVisionTasks('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/wasm');
      return FaceDetector.createFromOptions(vision, {
        baseOptions: {modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite'},
        runningMode: 'IMAGE', minDetectionConfidence: 0.65,
      });
    }).catch(error => { detectorPromise = undefined; throw error; });
  return detectorPromise;
}

function inspectSelfie(canvas, context, detector) {
  const { width, height } = canvas;
  const faces = detector.detect(canvas).detections;
  if (faces.length !== 1) return 'ให้มีใบหน้าคนเดียวอยู่กลางภาพ';
  const { boundingBox: face, keypoints } = faces[0];
  const eyes = keypoints.slice(0, 2);
  const centered = face.originX >= width * .045 && face.originY >= height * .045 &&
    face.originX + face.width <= width * .955 && face.originY + face.height <= height * .955;
  if (!centered || face.width < width * .24 || eyes.length !== 2 ||
      eyes.some(eye => eye.x < .08 || eye.x > .92 || eye.y < .08 || eye.y > .85) ||
      Math.abs(eyes[0].x - eyes[1].x) < .08 || Math.abs(eyes[0].y - eyes[1].y) > .10) {
    return 'ขยับหน้าให้อยู่กลางภาพและมองตรง ให้เห็นตาทั้งสองข้าง';
  }
  const pixels = context.getImageData(face.originX, face.originY, face.width, face.height);
  const gray = Array.from({ length: pixels.width * pixels.height }, (_, i) =>
    .299 * pixels.data[i * 4] + .587 * pixels.data[i * 4 + 1] + .114 * pixels.data[i * 4 + 2]);
  const average = gray.reduce((sum, value) => sum + value, 0) / gray.length;
  if (average < 45 || average > 225) return 'ปรับแสงให้เห็นใบหน้าชัดขึ้น';
  let sum = 0, squares = 0, count = 0;
  for (let y = 1; y < pixels.height - 1; y++) {
    for (let x = 1; x < pixels.width - 1; x++) {
      const i = y * pixels.width + x;
      const edge = gray[i - 1] + gray[i + 1] + gray[i - pixels.width] + gray[i + pixels.width] - 4 * gray[i];
      sum += edge;
      squares += edge * edge;
      count++;
    }
  }
  if (squares / count - (sum / count) ** 2 < 24) return 'ภาพเบลอ ถือกล้องให้นิ่งแล้วถ่ายใหม่';
  return '';
}

function takeFreshSelfie() {
  return new Promise((resolve, reject) => {
    let stream;
    let photo;
    let failure;
    photoStatus.textContent = 'กำลังเปิดกล้องและโหลดตัวตรวจรูป…';
    take.disabled = true;
    capture.showModal();
    capture.addEventListener('close', () => {
      stream?.getTracks().forEach(track => track.stop());
      preview.srcObject = null;
      take.onclick = null;
      if (failure) reject(failure);
      else resolve(photo);
    }, { once: true });
    Promise.all([
      navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { exact: 'user' } } })
        .then(value => {
          if (!capture.open) { value.getTracks().forEach(track => track.stop()); return; }
          stream = value;
          preview.srcObject = value;
          return preview.play();
        }),
      getFaceDetector(),
    ]).then(([, detector]) => {
      if (!capture.open) return;
      photoStatus.textContent = '';
      take.disabled = false;
      take.onclick = () => {
        if (!preview.videoWidth) return;
        try {
          const canvas = document.createElement('canvas');
          const scale = Math.min(1, 480 / Math.max(preview.videoWidth, preview.videoHeight));
          canvas.width = Math.round(preview.videoWidth * scale);
          canvas.height = Math.round(preview.videoHeight * scale);
          const context = canvas.getContext('2d', { willReadFrequently: true });
          context.drawImage(preview, 0, 0, canvas.width, canvas.height);
          const hint = inspectSelfie(canvas, context, detector);
          if (hint) { photoStatus.textContent = hint; return; }
          photo = canvas.toDataURL('image/jpeg', .72).split(',')[1];
          capture.close();
        } catch {
          photoStatus.textContent = 'ยังตรวจรูปไม่ได้ กรุณาลองถ่ายใหม่';
        }
      };
    }).catch(() => {
      if (!capture.open) return;
      failure = new Error('เปิดกล้องหน้าหรือระบบตรวจรูปไม่สำเร็จ กรุณาตรวจสิทธิ์กล้องและการเชื่อมต่อ');
      capture.close();
    });
  });
}

function preciseLocationHint() {
  const appleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  return appleMobile
    ? 'iPhone: การตั้งค่า → ความเป็นส่วนตัวและความปลอดภัย → บริการหาตำแหน่งที่ตั้ง → Safari Websites หรือ LINE → เปิดตำแหน่งที่ตั้งจริง แล้วลองใหม่'
    : 'เปิดตำแหน่งแบบแม่นยำให้ LINE หรือเบราว์เซอร์ แล้วลองใหม่ที่จุดลงเวลา';
}

function readLocation(preferPrecise) {
  if (!navigator.geolocation) {
    return Promise.reject(new Error('เบราว์เซอร์นี้อ่านตำแหน่งไม่ได้ กรุณาเปิดลิงก์ใน LINE บนมือถือ'));
  }
  const messages = {
    1: 'ยังไม่ได้อนุญาตตำแหน่ง · ' + preciseLocationHint(),
    2: 'เครื่องยังระบุตำแหน่งไม่ได้ ลองเปิด Wi-Fi และตำแหน่งแบบแม่นยำ แล้วออกไปจุดที่เปิดโล่ง',
    3: 'รอตำแหน่งนานเกินไป ลองใหม่ใกล้หน้าต่าง หรือใช้ LINE บนมือถือที่สาขา',
  };
  return new Promise((resolve, reject) => {
    const read = (enableHighAccuracy) => navigator.geolocation.getCurrentPosition(
      ({coords}) => {
        if (coords.accuracy <= 100) {
          resolve({latitude:coords.latitude, longitude:coords.longitude, accuracy:coords.accuracy});
        } else if (!enableHighAccuracy) {
          read(true);
        } else {
          reject(new Error('ตำแหน่งคลาดเคลื่อน ' + Math.ceil(coords.accuracy) + ' เมตร (ต้องไม่เกิน 100 เมตร) · ' + preciseLocationHint()));
        }
      },
      ({code}) => {
        if (!enableHighAccuracy && (code === 2 || code === 3)) {
          read(true);
        } else {
          reject(new Error(messages[code] || 'อ่านตำแหน่งไม่ได้ ลองใช้ LINE บนมือถือที่สาขา'));
        }
      },
      { enableHighAccuracy, timeout: enableHighAccuracy ? 15000 : 6000, maximumAge: 0 },
    );
    read(preferPrecise);
  });
}
function readManagerLocation() {
  if (!navigator.geolocation) return Promise.resolve({});
  return new Promise(resolve => navigator.geolocation.getCurrentPosition(
    ({coords}) => resolve({latitude:coords.latitude, longitude:coords.longitude, accuracy:coords.accuracy}),
    () => resolve({}), {enableHighAccuracy:false, timeout:5000, maximumAge:0}));
}

function greetEmployee(employee) {
  welcomeTeam = employee.payroll_group === 'office' ? 'office' : 'retail';
  renderWelcome();
}
attendance.addEventListener('click', async event => {
  const action = event.target.dataset.testAction;
  if (!action) return;
  const status = document.getElementById('clock-status');
  const appreciation = document.getElementById('clock-appreciation');
  const actionLabel = action === 'CHECK_IN' ? 'เช็กอิน' : 'เช็กเอาต์';
  status.dataset.result = 'pending';
  status.textContent = 'กำลังตรวจสอบ' + actionLabel + '…';
  appreciation.hidden = true;
  appreciation.replaceChildren();
  const buttons = attendance.querySelectorAll('button[data-test-action]');
  buttons.forEach(item => { item.disabled = true; });
  try {
    let payload = pending.get(action);
    if (!payload) {
      status.textContent = 'กำลังอ่านตำแหน่ง…';
      const location = await (mobileManagerClock ? readManagerLocation() : readLocation(officeClock));
      const selfie = mobileManagerClock ? undefined : await takeFreshSelfie();
      if (!mobileManagerClock && !selfie) { status.dataset.result = 'error'; status.textContent = 'ยังไม่ได้' + actionLabel + ' · ยกเลิกการถ่ายรูป'; return; }
      payload = { action, key: crypto.randomUUID(), ...location, selfie };
      pending.set(action, payload);
    }
    status.textContent = 'กำลังบันทึก…';
    const send = () => fetch('/api/staging/attendance', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + liff.getIDToken(), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let result = await send();
    let data = await result.json();
    if (data.error === 'confirm_early_checkout') {
      const hours = Math.floor(data.remaining_minutes / 60);
      const minutes = data.remaining_minutes % 60;
      if (!window.confirm('ยังไม่ครบ 9 ชั่วโมง เหลือ ' + hours + ' ชม. ' + minutes + ' นาที แน่ใจไหมว่าจะเช็กเอาต์?')) {
        pending.delete(action);
        status.dataset.result = 'error';
        status.textContent = 'ยังไม่ได้เช็กเอาต์';
        return;
      }
      payload.confirmedCheckIn = data.check_in_id;
      result = await send();
      data = await result.json();
    }
    if (result.status < 500 && result.status !== 401) pending.delete(action);
    status.dataset.result = result.ok && data.event ? 'success' : 'error';
    if (data.event) {
      if (result.ok) {
        latestAttendance.hidden = false;
        latestAttendance.textContent = 'ล่าสุด ' + (action === 'CHECK_IN' ? 'เช็กอิน' : 'เช็กเอาต์') + ' ' + formatThaiTime(data.event.recorded_at);
      }
      const time = formatThaiTime(data.event.recorded_at);
      if (result.ok) {
        setOpenCheckIn(action === 'CHECK_IN' ? data.event.recorded_at : null);
        if (action === 'CHECK_IN') showMissedCheckout(data.missed, true);
        void loadOfficeBreak();
      }
      const label = action === 'CHECK_IN' ? 'เช็กอิน' : 'เช็กเอาต์';
      status.textContent = result.ok ? label + 'สำเร็จ ' + time +
        (mobileManagerClock ? (data.closestBranch ? ' · ใกล้ ' + data.closestBranch : ' · ไม่ระบุตำแหน่งสาขา') : '') :
        action === 'CHECK_IN' && data.event.action === 'CHECK_IN'
          ? 'ยังมีเช็กอินค้างจาก ' + time + ' กรุณาปิดรายการเดิมก่อนเช็กอินใหม่'
          : 'ไม่ได้บันทึกซ้ำ · ' + label + 'ไว้แล้วเมื่อ ' + time;
      if (result.ok && data.appreciation) {
        const thankYou = document.createElement('p');
        thankYou.textContent = data.appreciation.message;
        const occasions = data.appreciation.occasions.map(message => {
          const greeting = document.createElement('p');
          greeting.className = 'occasion';
          greeting.textContent = message;
          return greeting;
        });
        appreciation.replaceChildren(...occasions, thankYou);
        appreciation.hidden = false;
      }
    } else {
      const messages = {
        attendance_conflict: action === 'CHECK_IN' ? 'ยังเช็กอินรายการนี้ไม่ได้ กรุณาตรวจรายการล่าสุดก่อน' : 'ยังเช็กเอาต์ไม่ได้ กรุณาเช็กอินก่อน',
        outside_branch: officeClock ? 'GPS อ่านตำแหน่งอยู่นอกรัศมี 50 เมตร ลองเปิดตำแหน่งแบบแม่นยำแล้วลงเวลาใกล้หมุดออฟฟิศ' : 'อยู่นอกรัศมีสาขา กรุณาเข้าใกล้จุดลงเวลาแล้วลองใหม่',
        gps_accuracy_required: 'ตำแหน่งยังคลาดเคลื่อน · ' + preciseLocationHint(),
        branch_gps_unavailable: 'ยังไม่ได้ตั้งพิกัดสำหรับสาขานี้',
        selfie_required: 'ระบบยังรับรูปไม่สำเร็จ กรุณาถ่ายใหม่',
        line_login_required: 'กรุณาตรวจบัญชี LINE อีกครั้ง',
      };
      status.textContent = 'ยังไม่สำเร็จ · ' + (messages[data.error] || 'ยังยืนยันผลไม่ได้ กดปุ่มเดิมเพื่อตรวจรายการอีกครั้ง');
    }
  } catch (error) {
    status.dataset.result = 'error';
    status.textContent = 'ยังไม่สำเร็จ · ' + (error instanceof TypeError ? 'เชื่อมต่อไม่ได้ กรุณาลองอีกครั้ง' : error.message);
  } finally {
    buttons.forEach(item => { item.disabled = false; });
  }
});
pair.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = pair.querySelector('button');
  submit.disabled = true;
  try {
    const result = await fetch('/api/staging/pair', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + liff.getIDToken(), 'Content-Type': 'text/plain' },
      body: pair.elements.code.value.trim(),
    });
    if (result.ok) {
      const { employee } = await result.json();
      greetEmployee(employee);
      pair.reset();
      pair.hidden = true;
      attendance.hidden = false;
      status.textContent = 'เชื่อมบัญชีพนักงานสำเร็จ';
    } else {
      status.textContent = 'ผูกบัญชีไม่สำเร็จ กรุณาตรวจรหัสหรือขอรหัสใหม่';
    }
  } catch {
    status.textContent = 'เชื่อมต่อไม่ได้ กรุณาลองอีกครั้ง';
  } finally {
    submit.disabled = false;
  }
});
let liffReady;
async function checkAccount(startLogin = false) {
  if (button.disabled) return;
  button.disabled = true;
  renew.hidden = true;
  status.textContent = 'กำลังตรวจบัญชี…';
  try {
    liffReady ??= liff.init({ liffId: ${JSON.stringify(env.HR_LIFF_ID)} }).catch(error => {
      liffReady = undefined;
      throw error;
    });
    await liffReady;
    if (!liff.isLoggedIn()) {
      status.textContent = '';
      if (startLogin) liff.login();
      return;
    }
    const token = liff.getIDToken();
    if (!token) throw new Error('LINE ID token missing');
    const result = await fetch('/api/me', { headers: { Authorization: 'Bearer ' + token } });
    if (result.ok) {
      const { employee, openCheckIn, missed, latestAttendance, officeSchedule, canManageStaff, canPreviewRoster, serverNow } = await result.json();
      serverClock = Number.isFinite(serverNow) ? { now: serverNow, started: performance.now() } : null;
      const isOwner = employee.role === 'OWNER';
      languageSelect.hidden = true;
      document.getElementById('welcome').hidden = isOwner;
      document.getElementById('account-status').hidden = isOwner;
      managerClock = employee.role === 'MANAGER' && canManageStaff === true;
      mobileManagerClock = managerClock && employee.payroll_group !== 'office';
      officeClock = employee.payroll_group === 'office';
      staffRegistrationPhase = employee.role === 'STAFF' && onboardingOnly;
      attendance.hidden = (!managerClock && employee.role !== 'STAFF') || !employee.employee_code.startsWith('TEST-') ||
        !employee.home_branch_id.startsWith('TEST-');
      document.getElementById('manager-personal-links').hidden = !managerClock && employee.role !== 'STAFF';
      document.getElementById('manager-admin').hidden = !managerClock;
      if (mobileManagerClock) {
        document.getElementById('clock-site-hint').textContent = 'ลงเวลาได้ทุกที่ตามสะดวก เมื่ออนุญาตตำแหน่ง ระบบจะแสดงสาขาหน้าร้านที่ใกล้ที่สุด';
        document.getElementById('manual-checkout').hidden = true;
      } else if (managerClock) {
        document.getElementById('clock-site-hint').textContent = 'เปิด GPS และถ่ายเซลฟี่ทั้งตอนเข้าและออก ภายใน 50 เมตรจากหมุดออฟฟิศ';
      }
      if (!isOwner) greetEmployee(employee);
      if (!attendance.hidden) {
        setOpenCheckIn(openCheckIn);
        showMissedCheckout(missed, Boolean(openCheckIn && missed && latestAttendance?.work_date > missed.work_date));
        renderWorkday(officeSchedule, latestAttendance);
        void loadOfficeBreak();
      }
      renderHrMenu(employee, canManageStaff, canPreviewRoster);
      configureOwnerViews(employee, canManageStaff, canPreviewRoster);
      button.hidden = true;
      status.textContent = 'ยืนยันบัญชี HR for Allสำเร็จ';
    }
    else if (result.status === 403) {
      languageSelect.hidden = true;
      await showRegistration();
    }
    else if (result.status === 401) {
      renew.hidden = liff.isInClient();
      button.hidden = true;
      status.textContent = renew.hidden
        ? 'LINE ไม่ยืนยันเซสชันนี้ กรุณาปิดหน้าแล้วเปิดจากลิงก์ HR for Allอีกครั้ง'
        : 'LINE ไม่ยืนยันเซสชันนี้ กดเข้าสู่ระบบ LINE ใหม่เพื่อเริ่มเซสชันใหม่';
    }
    else status.textContent = 'ระบบตรวจบัญชี LINE ไม่พร้อมชั่วคราว (503)';
  } catch {
    status.textContent = 'เปิดผ่านลิงก์ HR for Allแล้วลองอีกครั้ง';
  } finally {
    button.disabled = false;
  }
}
button.addEventListener('click', () => checkAccount(true));
if (registrationPreviewMode) {
  document.getElementById('account-status').hidden = true;
  document.getElementById('welcome').hidden = true;
  languageSelect.hidden = true;
  registration.hidden = false;
  registrationBranches = ${JSON.stringify(previewBranches).replaceAll("<", "\\u003c")};
  renderRegistration();
  registration.elements.document.disabled = true;
} else if (profilePreviewMode) {
  document.getElementById('account-status').hidden = true;
  document.getElementById('welcome').hidden = true;
  const previewBack = document.getElementById('profile-back');
  previewBack.textContent = 'กลับหน้า HR';
  previewBack.onclick = () => window.location.assign('/liff/');
  languageSelect.hidden = true;
  showPersonalInformation(staffPreviewMode);
} else if (typeof liff !== 'undefined') void checkAccount();
</script>
</body>
</html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/preview/staff-profile') return liffPage(env, 'staff-profile');
    if (request.method === 'GET' && path === '/preview/profile') return liffPage(env, 'profile');
    if (request.method === 'GET' && path === '/preview/registration') return liffPage(env, 'registration', env.HR_DB ? await registrationOptions(env.HR_DB) : []);
    if (request.method === 'GET' && path === '/liff/') return liffPage(env);
    const operation = env.HR_ENVIRONMENT === 'staging' ? new Map([
      ['POST /api/staging/pair', 'pair'],
      ['GET /api/staging/registration', 'registration-options'],
      ['POST /api/staging/registration', 'registration'],
      ['GET /api/staging/application-review', 'application-list'],
      ['POST /api/staging/application-review', 'application-decision'],
      ['GET /api/staging/application-document', 'application-document'],
      ['GET /api/staging/staff-finances', 'staff-finances'],
      ['POST /api/staging/staff-finances', 'save-staff-finances'],
      ['GET /api/staging/staff-directory', 'staff-directory'],
      ['GET /api/staging/company-notices', 'company-notices'],
      ['GET /api/staging/staff-detail', 'staff-detail'],
      ['GET /api/staging/staff-document', 'staff-document'],
      ['GET /api/staging/legacy-employee-record', 'legacy-employee-record'],
      ['GET /api/staging/legacy-attendance-history', 'legacy-attendance-history'],
      ['GET /api/staging/staff-attendance-photo', 'staff-attendance-photo'],
      ['POST /api/staging/staff-change', 'staff-change'],
      ['POST /api/staging/set-leave-approver', 'set-leave-approver'],
      ['POST /api/staging/promote-office-manager', 'promote-office-manager'],
      ['POST /api/staging/staff-access', 'staff-access'],
      ['GET /api/staging/legacy-roster-preview', 'legacy-roster-preview'],
      ['GET /api/staging/attendance-history', 'attendance-history'],
      ['GET /api/staging/my-profile', 'self-profile'],
      ['POST /api/staging/my-profile', 'profile-submit'],
      ['GET /api/staging/profile-review', 'profile-queue'],
      ['POST /api/staging/profile-review', 'profile-decision'],
      ['GET /api/staging/my-schedule', 'my-schedule'],
      ['GET /api/staging/monthly-shifts', 'monthly-shifts'],
      ['POST /api/staging/monthly-shifts', 'save-monthly-shifts'],
      ['POST /api/staging/publish-shift', 'publish-shift'],
      ['GET /api/staging/leave', 'leave-list'],
      ['POST /api/staging/leave', 'leave-submit'],
      ['POST /api/staging/leave-cancel', 'leave-cancel'],
      ['GET /api/staging/leave-review', 'leave-queue'],
      ['POST /api/staging/leave-review', 'leave-decision'],
      ['GET /api/staging/team-attendance', 'team-attendance'],
      ['GET /api/staging/team-attendance-calendar', 'team-attendance-calendar'],
      ['GET /api/staging/team-attendance-people', 'team-attendance-people'],
      ['GET /api/staging/team-attendance-export', 'team-attendance-export'],
      ['POST /api/staging/attendance', 'attendance'],
      ['GET /api/staging/office-break', 'office-break'],
      ['POST /api/staging/office-break', 'office-break'],
      ['POST /api/staging/checkout-request', 'checkout-request'],
      ['GET /api/staging/checkout-review', 'review-list'],
      ['POST /api/staging/checkout-review', 'review-checkout'],
      ['GET /api/staging/attendance-adjustments', 'attendance-adjustment-list'],
      ['POST /api/staging/attendance-adjustments', 'attendance-adjustment-submit'],
      ['POST /api/staging/attendance-adjustments/review', 'attendance-adjustment-review'],
    ]).get(request.method + ' ' + path) : undefined;
    if (!operation && (request.method !== 'GET' || !['/healthz', '/api/me'].includes(path))) {
      return new Response(null, { status: 404 });
    }

    try {
      if (operation || path === '/api/me') return await readMyEmployee(request, env, operation);
      const ready = await databaseIsReady(env);
      return response({ ready }, ready ? 200 : 503);
    } catch (error) {
      console.warn('HR request failed', { path, type: error?.name });
      if (path === '/healthz') return response({ ready: false }, 503);
      return response({ error: 'service_unavailable' }, 503);
    }
  },
};
