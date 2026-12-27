import { strToU8, zipSync } from 'fflate';

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

/** Smallest workbook that Excel opens. */
function xlsx(rows: string[][]): Buffer {
  const sheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows.map((r) => `<row>${r.map((c) => `<c t="inlineStr"><is><t>${xml(c)}</t></is></c>`).join('')}</row>`).join('')}</sheetData></worksheet>`;
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships', type = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  return Buffer.from(zipSync({
    '[Content_Types].xml': strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${type}.worksheet+xml"/></Types>`),
    '_rels/.rels': strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    'xl/workbook.xml': strToU8(`<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${rel}"><sheets><sheet name="List" sheetId="1" r:id="r1"/></sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
    'xl/worksheets/sheet1.xml': strToU8(sheet),
  }));
}

/** One page of plain text. */
function pdf(lines: string[]): Buffer {
  const text = `BT /F1 12 Tf 60 780 Td 18 TL ${lines.map((l) => `(${l.replace(/[()\\]/g, '\\$&')}) Tj T*`).join(' ')} ET`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let out = '%PDF-1.4\n';
  const at = objects.map((o, i) => { const start = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return start; });
  const xref = out.length;
  out += `xref\n0 6\n0000000000 65535 f \n${at.map((a) => `${String(a).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

/** Attachments of the sample messages, by the remote id of the message. */
export const DEMO_FILES: Record<string, () => Buffer> = {
  quote: () => xlsx([['Floor', 'Rooms', 'Bedside tables'], ['1', '101 to 110', '20'], ['2', '201 to 210', '20'], ['Total', '20 rooms', '40']]),
  invoice: () => pdf(['Brandt Timber', 'Invoice 10-3381', '', 'Oak planks, 52 mm, 6.2 cubic metres: 4,812.30 euros including VAT', 'Payable within 14 days, without deductions.', 'Order number: LF-2290']),
  catalog: () => pdf(['Lindner Furniture, catalog proof 2', '', 'Page 12: bedside table Fjord, oak', 'Page 15: dining table Holm, ash', 'Please send corrections by Friday.']),
  project: () => pdf(['Library, floor plan version 3', '', 'Shelf wall north: 7.40 m wide, 2.60 m high', 'Shelf wall east: 3.10 m wide, 2.60 m high']),
};
