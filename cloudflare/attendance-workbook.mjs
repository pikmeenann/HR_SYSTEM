const sheetNamespace = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const officeRelationships = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageRelationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const contentTypes = 'http://schemas.openxmlformats.org/package/2006/content-types';
const attendanceStyles = `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:x14ac="http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
<numFmts count="1">
<numFmt numFmtId="164" formatCode="HH:mm"/>
</numFmts>
<fonts count="6">
<font>
<sz val="10.0"/>
<color rgb="FF000000"/>
<name val="Arial"/>
<scheme val="minor"/>
</font>
<font>
<b/>
<sz val="16.0"/>
<color theme="1"/>
<name val="Arial"/>
<scheme val="minor"/>
</font>
<font>
<b/>
<color theme="1"/>
<name val="Arial"/>
<scheme val="minor"/>
</font>
<font>
<color theme="1"/>
<name val="Arial"/>
<scheme val="minor"/>
</font>
<font>
<b/>
<color theme="1"/>
<name val="Arial"/>
</font>
<font>
<color theme="1"/>
<name val="Arial"/>
</font>
</fonts>
<fills count="7">
<fill>
<patternFill patternType="none"/>
</fill>
<fill>
<patternFill patternType="lightGray"/>
</fill>
<fill>
<patternFill patternType="solid">
<fgColor rgb="FFD9EAD3"/>
<bgColor rgb="FFD9EAD3"/>
</patternFill>
</fill>
<fill>
<patternFill patternType="solid">
<fgColor rgb="FFFCE5CD"/>
<bgColor rgb="FFFCE5CD"/>
</patternFill>
</fill>
<fill>
<patternFill patternType="solid">
<fgColor rgb="FFFFF2CC"/>
<bgColor rgb="FFFFF2CC"/>
</patternFill>
</fill>
<fill>
<patternFill patternType="solid">
<fgColor rgb="FFEAF2F8"/>
<bgColor rgb="FFEAF2F8"/>
</patternFill>
</fill>
<fill>
<patternFill patternType="solid">
<fgColor rgb="FFF3F3F3"/>
<bgColor rgb="FFF3F3F3"/>
</patternFill>
</fill>
</fills>
<borders count="2">
<border/>
<border>
<left style="thin">
<color rgb="FF000000"/>
</left>
<right style="thin">
<color rgb="FF000000"/>
</right>
<top style="thin">
<color rgb="FF000000"/>
</top>
<bottom style="thin">
<color rgb="FF000000"/>
</bottom>
</border>
</borders>
<cellStyleXfs count="1">
<xf borderId="0" fillId="0" fontId="0" numFmtId="0" applyAlignment="1" applyFont="1"/>
</cellStyleXfs>
<cellXfs count="14">
<xf borderId="0" fillId="0" fontId="0" numFmtId="0" xfId="0" applyAlignment="1" applyFont="1">
<alignment readingOrder="0" shrinkToFit="0" vertical="bottom" wrapText="0"/>
</xf>
<xf borderId="0" fillId="2" fontId="1" numFmtId="0" xfId="0" applyAlignment="1" applyFill="1" applyFont="1">
<alignment horizontal="center" readingOrder="0" shrinkToFit="0" vertical="center" wrapText="1"/>
</xf>
<xf borderId="0" fillId="0" fontId="2" numFmtId="0" xfId="0" applyAlignment="1" applyFont="1">
<alignment horizontal="center" readingOrder="0" shrinkToFit="0" vertical="center" wrapText="1"/>
</xf>
<xf borderId="0" fillId="0" fontId="3" numFmtId="0" xfId="0" applyAlignment="1" applyFont="1">
<alignment shrinkToFit="0" vertical="center" wrapText="1"/>
</xf>
<xf borderId="0" fillId="3" fontId="4" numFmtId="0" xfId="0" applyAlignment="1" applyFill="1" applyFont="1">
<alignment readingOrder="0" shrinkToFit="0" vertical="center" wrapText="1"/>
</xf>
<xf borderId="1" fillId="4" fontId="4" numFmtId="0" xfId="0" applyAlignment="1" applyBorder="1" applyFill="1" applyFont="1">
<alignment horizontal="center" readingOrder="0" shrinkToFit="0" vertical="center" wrapText="1"/>
</xf>
<xf borderId="1" fillId="0" fontId="5" numFmtId="0" xfId="0" applyAlignment="1" applyBorder="1" applyFont="1">
<alignment horizontal="center" readingOrder="0" shrinkToFit="0" vertical="center" wrapText="1"/>
</xf>
<xf borderId="1" fillId="0" fontId="5" numFmtId="0" xfId="0" applyAlignment="1" applyBorder="1" applyFont="1">
<alignment horizontal="center" readingOrder="0" shrinkToFit="0" vertical="center" wrapText="1"/>
</xf>
<xf borderId="1" fillId="0" fontId="5" numFmtId="164" xfId="0" applyAlignment="1" applyBorder="1" applyFont="1" applyNumberFormat="1">
<alignment horizontal="center" shrinkToFit="0" vertical="center" wrapText="1"/>
</xf>
<xf borderId="1" fillId="5" fontId="5" numFmtId="0" xfId="0" applyAlignment="1" applyBorder="1" applyFill="1" applyFont="1">
<alignment horizontal="center" shrinkToFit="0" vertical="center" wrapText="1"/>
</xf>
<xf borderId="1" fillId="6" fontId="5" numFmtId="0" xfId="0" applyAlignment="1" applyBorder="1" applyFill="1" applyFont="1">
<alignment horizontal="center" readingOrder="0" shrinkToFit="0" vertical="center" wrapText="1"/>
</xf>
<xf borderId="1" fillId="6" fontId="5" numFmtId="0" xfId="0" applyAlignment="1" applyBorder="1" applyFill="1" applyFont="1">
<alignment horizontal="center" readingOrder="0" shrinkToFit="0" vertical="center" wrapText="1"/>
</xf>
<xf borderId="1" fillId="0" fontId="5" numFmtId="164" xfId="0" applyAlignment="1" applyBorder="1" applyFont="1" applyNumberFormat="1">
<alignment horizontal="center" readingOrder="0" shrinkToFit="0" vertical="center" wrapText="1"/>
</xf>
<xf borderId="0" fillId="0" fontId="3" numFmtId="0" xfId="0" applyAlignment="1" applyFont="1">
<alignment vertical="center"/>
</xf>
</cellXfs>
<cellStyles count="1">
<cellStyle xfId="0" name="Normal" builtinId="0"/>
</cellStyles>
<dxfs count="0"/>
</styleSheet>`;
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
    const merges = [];
    const cells = rows.map(({ values, styles, merged }, i) => {
      const row = i + 1;
      if (merged) merges.push('<mergeCell ref="A' + row + ':F' + row + '"/>');
      return '<row r="' + row + '">' + styles.map((style, j) => {
        const ref = String.fromCharCode(65 + j) + row;
        const cell = '<c r="' + ref + '" s="' + style + '"';
        const value = values[j];
        if (value == null || value === '') return cell + '/>';
        if (typeof value === 'number') return cell + '><v>' + value + '</v></c>';
        return cell + ' t="inlineStr"><is><t xml:space="preserve">' +
          xmlText(value) + '</t></is></c>';
      }).join('') + '</row>';
    }).join('');
    return { title, number, path: 'xl/worksheets/sheet' + number + '.xml',
      xml: '<worksheet xmlns="' + sheetNamespace + '"><sheetPr><tabColor rgb="FF93C47D"/><outlinePr summaryBelow="0" summaryRight="0"/></sheetPr>' +
        '<sheetViews><sheetView workbookViewId="0">' +
        '<pane ySplit="2" topLeftCell="A3" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
        '<sheetFormatPr customHeight="1" defaultColWidth="12.63" defaultRowHeight="15.75"/>' +
        '<cols><col min="1" max="1" width="13.88" customWidth="1"/><col min="2" max="2" width="9.5" customWidth="1"/>' +
        '<col min="3" max="6" width="15.75" customWidth="1"/></cols><sheetData>' + cells + '</sheetData>' +
        '<mergeCells count="' + merges.length + '">' + merges.join('') + '</mergeCells></worksheet>' };
  });
  return archive([
    ['[Content_Types].xml', '<Types xmlns="' + contentTypes + '">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      entries.map(sheet => '<Override PartName="/' + sheet.path +
        '" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') + '</Types>'],
    ['_rels/.rels', '<Relationships xmlns="' + packageRelationships + '"><Relationship Id="rId1" Type="' +
      officeRelationships + '/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', '<workbook xmlns="' + sheetNamespace + '" xmlns:r="' + officeRelationships +
      '"><bookViews><workbookView/></bookViews><sheets>' + entries.map(sheet => '<sheet name="' + xmlText(sheet.title) +
        '" sheetId="' + sheet.number + '" r:id="rId' + sheet.number + '"/>').join('') + '</sheets></workbook>'],
    ['xl/styles.xml', attendanceStyles],
    ['xl/_rels/workbook.xml.rels', '<Relationships xmlns="' + packageRelationships + '">' +
      '<Relationship Id="rIdStyles" Type="' + officeRelationships + '/styles" Target="styles.xml"/>' +
      entries.map(sheet => '<Relationship Id="rId' + sheet.number + '" Type="' + officeRelationships +
        '/worksheet" Target="' + sheet.path.slice(3) + '"/>').join('') + '</Relationships>'],
    ...entries.map(sheet => [sheet.path, sheet.xml]),
  ]);
}
