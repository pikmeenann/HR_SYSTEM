const batchSize = 250;
const maxBatches = 8;
const tokenUrl = 'https://oauth2.googleapis.com/token';

function base64url(value) {
  return btoa(String.fromCharCode(...value)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function readToken(env) {
  const key = JSON.parse(env.RETAIL_SHEETS_CREDENTIAL);
  const encoder = new TextEncoder();
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(encoder.encode(JSON.stringify({alg:'RS256',typ:'JWT'})));
  const claims = base64url(encoder.encode(JSON.stringify({
    iss:key.client_email, aud:tokenUrl, scope:'https://www.googleapis.com/auth/spreadsheets.readonly',
    iat:now, exp:now+300,
  })));
  const material = key.private_key.replace(/-----[^-]+-----|\s/g, '');
  const privateKey = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(material), c => c.charCodeAt(0)),
    {name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'}, false, ['sign']);
  const input = header + '.' + claims;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, encoder.encode(input));
  const response = await fetch(tokenUrl,{method:'POST',body:new URLSearchParams({
    grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion:input+'.'+base64url(new Uint8Array(signature)),
  })});
  if (!response.ok) throw new Error('Google token request failed ('+response.status+')');
  const {access_token} = await response.json();
  return access_token;
}

function dateValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(Math.round((value-25569)*86400000)).toISOString().slice(0,19);
  }
  if (typeof value !== 'string') throw new Error('Invalid date in retail attendance sheet');
  const text = value.trim();
  if (/^\d{4}-\d\d-\d\d(?:[ T]\d\d:\d\d:\d\d)?$/.test(text)) return text.replace(' ','T');
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s+(\d{1,2}):(\d\d):(\d\d)$/.exec(text);
  if (!match) throw new Error('Unrecognized timestamp in retail attendance sheet');
  const [,day,month,year,hour,minute,second] = match;
  return year+'-'+month.padStart(2,'0')+'-'+day.padStart(2,'0')+'T'+hour.padStart(2,'0')+':'+minute+':'+second;
}

export default {
  async scheduled(_event, env) {
    const db = env.HR_DB;
    const checkpoint = await db.prepare('SELECT next_row FROM retail_attendance_sync_state WHERE id=1').first();
    let start = checkpoint.next_row;
    const token = await readToken(env);
    for (let batch = 0; batch < maxBatches; batch++) {
      const processed = await syncPage(env, token, start);
      if (processed < batchSize) return;
      start += processed;
    }
    console.warn('Retail attendance sync reached its per-run limit', {nextRow:start});
  },
};

async function syncPage(env, token, start) {
  const db = env.HR_DB;
  const range = 'Store_Attendance!A'+start+':F'+(start+batchSize-1);
  const url = 'https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(env.RETAIL_SHEET_ID)+
    '/values/'+encodeURIComponent(range)+'?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER';
  const response = await fetch(url,{headers:{Authorization:'Bearer '+token}});
  if (!response.ok) throw new Error('Google Sheets read failed ('+response.status+')');
  const {values=[]} = await response.json();
  const rows = values.map(([id,when,date,employee,branch,action]) => {
    if (typeof id !== 'string' || !/^ATT_[A-Za-z0-9_-]+$/.test(id) ||
      typeof employee !== 'string' || !/^EMP\d+$/.test(employee) ||
      typeof branch !== 'string' || !/^[PC] [A-Z0-9]+$/.test(branch) ||
      !['CHECK_IN','CHECK_OUT'].includes(action)) throw new Error('Invalid row in retail attendance sheet');
    return [id,dateValue(when),dateValue(date).slice(0,10),employee,branch,action];
  });
  const advance = db.prepare("UPDATE retail_attendance_sync_state SET next_row=?,last_success_at=datetime('now') WHERE id=1 AND next_row=?")
    .bind(start+rows.length,start);
  if (!rows.length) {
    await advance.run();
    return 0;
  }
  const uniqueRows = new Map();
  for (const row of rows) {
    const previous = uniqueRows.get(row[0]);
    if (previous && previous.some((value, index) => value !== row[index])) {
      throw new Error('Conflicting duplicate retail attendance in sheet batch starting at row ' + start);
    }
    uniqueRows.set(row[0], row);
  }
  const retailBranches = "SELECT branch_id FROM registration_options WHERE active=1 AND employer_code IN ('PIKMEE','CADO')";
  const unmapped = await db.prepare(`SELECT j.key AS offset FROM json_each(?) j
    WHERE NOT EXISTS (SELECT 1 FROM legacy_archive_Attendance_Log INDEXED BY hr_legacy_attendance_att_id
      WHERE att_id=json_extract(j.value,'$[0]'))
    AND (NOT EXISTS (SELECT 1 FROM legacy_roster_preview WHERE employee_code=json_extract(j.value,'$[3]'))
      OR ('TEST-'||json_extract(j.value,'$[4]')) NOT IN (${retailBranches}))
    LIMIT 1`).bind(JSON.stringify(rows)).first();
  if (unmapped) throw new Error('Unmapped retail attendance sheet row ' + (start + Number(unmapped.offset)));
  const insert = db.prepare("INSERT INTO legacy_archive_Attendance_Log (att_id,datetime,date,employee_code,branch_id,check_type) "+
      "SELECT json_extract(j.value,'$[0]'),json_extract(j.value,'$[1]'),json_extract(j.value,'$[2]'),"+
      "json_extract(j.value,'$[3]'),json_extract(j.value,'$[4]'),json_extract(j.value,'$[5]') FROM json_each(?) j "+
      "WHERE (SELECT next_row FROM retail_attendance_sync_state WHERE id=1)=? AND EXISTS "+
      "(SELECT 1 FROM legacy_roster_preview r WHERE r.employee_code=json_extract(j.value,'$[3]')) "+
      `AND ('TEST-'||json_extract(j.value,'$[4]')) IN (${retailBranches}) AND NOT EXISTS `+
      "(SELECT 1 FROM legacy_archive_Attendance_Log a INDEXED BY hr_legacy_attendance_att_id "+
      "WHERE a.att_id=json_extract(j.value,'$[0]'))").bind(JSON.stringify([...uniqueRows.values()]), start);
  const [result, checkpointUpdate] = await db.batch([insert, advance]);
  console.log('Retail attendance sync', {read:rows.length,inserted:result.meta.changes,
    batchRowsRead:(result.meta.rows_read ?? 0) + (checkpointUpdate.meta.rows_read ?? 0)});
  return checkpointUpdate.meta.changes ? rows.length : 0;
}
