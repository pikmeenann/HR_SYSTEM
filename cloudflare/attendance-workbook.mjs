const sheetNamespace = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const officeRelationships = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageRelationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const contentTypes = 'http://schemas.openxmlformats.org/package/2006/content-types';
const encoder = new TextEncoder();
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

function archive(files) {
  const records = [];
  let offset = 0;
  let directorySize = 0;
  for (const [path, xml] of files) {
    const name = encoder.encode(path);
    const data = encoder.encode('<?xml version="1.0" encoding="UTF-8"?>' + xml);
    let crc = 0xffffffff;
    for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
    crc ^= 0xffffffff;
    records.push({ name, data, crc, offset });
    offset += 30 + name.length + data.length;
    directorySize += 46 + name.length;
  }
  const bytes = new Uint8Array(offset + directorySize + 22);
  const view = new DataView(bytes.buffer);
  let directory = offset;
  for (const { name, data, crc, offset: local } of records) {
    view.setUint32(local, 0x04034b50, true);
    view.setUint16(local + 4, 20, true);
    view.setUint16(local + 12, 33, true);
    view.setUint32(local + 14, crc, true);
    view.setUint32(local + 18, data.length, true);
    view.setUint32(local + 22, data.length, true);
    view.setUint16(local + 26, name.length, true);
    bytes.set(name, local + 30);
    bytes.set(data, local + 30 + name.length);
    view.setUint32(directory, 0x02014b50, true);
    view.setUint16(directory + 4, 20, true);
    view.setUint16(directory + 6, 20, true);
    view.setUint16(directory + 14, 33, true);
    view.setUint32(directory + 16, crc, true);
    view.setUint32(directory + 20, data.length, true);
    view.setUint32(directory + 24, data.length, true);
    view.setUint16(directory + 28, name.length, true);
    view.setUint32(directory + 42, local, true);
    bytes.set(name, directory + 46);
    directory += 46 + name.length;
  }
  view.setUint32(directory, 0x06054b50, true);
  view.setUint16(directory + 8, records.length, true);
  view.setUint16(directory + 10, records.length, true);
  view.setUint32(directory + 12, directorySize, true);
  view.setUint32(directory + 16, offset, true);
  return bytes;
}

function xmlText(value) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export function attendanceWorkbook(sheets) {
  const names = new Set();
  const entries = sheets.map(({ name, rows }, index) => {
    const base = name.replace(/[\\/?*\[\]:]/g, ' ').trim().replace(/^'+|'+$/g, '') || 'สาขา';
    let title = base.slice(0, 31).replace(/'+$/, '');
    for (let suffix = 2; names.has(title.toLowerCase()); suffix++) {
      const tag = ' (' + suffix + ')';
      title = base.slice(0, 31 - tag.length) + tag;
    }
    names.add(title.toLowerCase());
    const number = index + 1;
    const cells = rows.map((row, i) => '<row r="' + (i + 1) + '">' + row.map((value, j) =>
      '<c r="' + String.fromCharCode(65 + j) + (i + 1) + '" t="inlineStr"><is><t xml:space="preserve">' +
      xmlText(value) + '</t></is></c>').join('') + '</row>').join('');
    return { title, number, path: 'xl/worksheets/sheet' + number + '.xml',
      xml: '<worksheet xmlns="' + sheetNamespace + '"><sheetViews><sheetView workbookViewId="0">' +
        '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
        '<cols><col min="1" max="5" width="20" customWidth="1"/><col min="6" max="7" width="25" customWidth="1"/>' +
        '<col min="8" max="9" width="14" customWidth="1"/><col min="10" max="10" width="36" customWidth="1"/></cols>' +
        '<sheetData>' + cells + '</sheetData></worksheet>' };
  });
  return archive([
    ['[Content_Types].xml', '<Types xmlns="' + contentTypes + '">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      entries.map(sheet => '<Override PartName="/' + sheet.path +
        '" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') + '</Types>'],
    ['_rels/.rels', '<Relationships xmlns="' + packageRelationships + '"><Relationship Id="rId1" Type="' +
      officeRelationships + '/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', '<workbook xmlns="' + sheetNamespace + '" xmlns:r="' + officeRelationships +
      '"><bookViews><workbookView/></bookViews><sheets>' + entries.map(sheet => '<sheet name="' + xmlText(sheet.title) +
        '" sheetId="' + sheet.number + '" r:id="rId' + sheet.number + '"/>').join('') + '</sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<Relationships xmlns="' + packageRelationships + '">' +
      entries.map(sheet => '<Relationship Id="rId' + sheet.number + '" Type="' + officeRelationships +
        '/worksheet" Target="' + sheet.path.slice(3) + '"/>').join('') + '</Relationships>'],
    ...entries.map(sheet => [sheet.path, sheet.xml]),
  ]);
}
