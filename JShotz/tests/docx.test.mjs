import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDocx, buildDocxParts } from '../flow-screenshot-extension/docx.js';
import { buildPdf, buildPdfParts, textWidth } from '../flow-screenshot-extension/pdf.js';
import { apiCellLines, styledLines, wrapStyled } from '../flow-screenshot-extension/api-text.js';

function readUint16(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readUint32(bytes, offset) {
  return (
    bytes[offset] |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)
  ) >>> 0;
}

function zipEntries(bytes) {
  const decoder = new TextDecoder();
  const entries = new Map();
  let offset = 0;

  while (readUint32(bytes, offset) === 0x04034b50) {
    const nameLength = readUint16(bytes, offset + 26);
    const extraLength = readUint16(bytes, offset + 28);
    const length = readUint32(bytes, offset + 22);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    const name = decoder.decode(bytes.subarray(nameStart, nameStart + nameLength));
    entries.set(name, bytes.slice(dataStart, dataStart + length));
    offset = dataStart + length;
  }

  return entries;
}

test('builds documents as chunks that reference the images and match the one-piece output', async () => {
  const jpeg = new Uint8Array(512 * 1024).map((_, index) => (index * 31) & 0xff);
  const pages = [{ title: 'Step', width: 100, height: 100, jpeg }];

  const pdfParts = buildPdfParts(pages);
  assert.ok(pdfParts.includes(jpeg), 'the PDF chunks reference the image instead of copying it');
  const docxParts = buildDocxParts(pages);
  assert.ok(docxParts.includes(jpeg), 'the Word chunks reference the image instead of copying it');

  const pdfBlob = Buffer.from(await new Blob(pdfParts).arrayBuffer());
  assert.equal(Buffer.compare(pdfBlob, Buffer.from(buildPdf(pages))), 0);
  // Word stamps the current time in whole seconds, so only the size is compared byte for byte.
  const docxBlob = new Uint8Array(await new Blob(docxParts).arrayBuffer());
  assert.equal(docxBlob.length, buildDocx(pages).length);
  assert.deepEqual([...docxBlob.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
});

test('stores the CRC-32 of embedded images that Word validates', () => {
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0x00, 0xff, 0xd9]);
  const bytes = buildDocx([{ title: 'Step', width: 10, height: 10, jpeg }]);
  let offset = 0;
  let stored = null;
  while (readUint32(bytes, offset) === 0x04034b50) {
    const nameLength = readUint16(bytes, offset + 26);
    const length = readUint32(bytes, offset + 22);
    const name = new TextDecoder().decode(bytes.subarray(offset + 30, offset + 30 + nameLength));
    if (name === 'word/media/image1.jpg') stored = readUint32(bytes, offset + 14);
    offset += 30 + nameLength + length;
  }
  // CRC-32 (IEEE) of the nine bytes above, computed independently.
  let value = 0xffffffff;
  for (const byte of jpeg) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  }
  assert.equal(stored, (value ^ 0xffffffff) >>> 0);
});

test('builds a Word document with screenshot headings, bracketed notes, and embedded JPEGs', () => {
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0x00, 0xff, 0xd9]);
  const bytes = buildDocx([
    {
      title: 'Sign in',
      note: 'Use the shared account',
      url: 'https://example.test/login?team=QA',
      time: '2026-09-13 10:00 UTC',
      width: 1920,
      height: 1080,
      jpeg
    }
  ]);

  assert.deepEqual([...bytes.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  const entries = zipEntries(bytes);
  assert.ok(entries.has('[Content_Types].xml'));
  assert.ok(entries.has('_rels/.rels'));
  assert.ok(entries.has('docProps/core.xml'));
  assert.ok(entries.has('docProps/app.xml'));
  assert.ok(entries.has('docProps/custom.xml'));
  assert.ok(entries.has('word/document.xml'));
  assert.ok(entries.has('word/header1.xml'));
  assert.ok(entries.has('word/footer1.xml'));
  assert.ok(entries.has('word/styles.xml'));
  assert.ok(entries.has('word/settings.xml'));
  assert.ok(entries.has('word/_rels/document.xml.rels'));
  assert.deepEqual(entries.get('word/media/image1.jpg'), jpeg);

  const documentXml = new TextDecoder().decode(entries.get('word/document.xml'));
  assert.match(documentXml, /Sign in \[Use the shared account\]/);
  assert.match(documentXml, /https:\/\/example\.test\/login\?team=QA/);
  assert.match(documentXml, /r:embed="rId3"/);
  assert.match(documentXml, /w:headerReference w:type="default" r:id="rId4"/);
  assert.match(documentXml, /w:footerReference w:type="default" r:id="rId5"/);
  assert.match(documentXml, /<w:b\/>[^>]*<w:color w:val="1A3366"\/><w:sz w:val="18"\/><\/w:rPr><w:t xml:space="preserve">Time of action: <\/w:t><\/w:r><w:r><w:rPr>[^]*?<w:t xml:space="preserve">2026-09-13 10:00 UTC<\/w:t>/);
  assert.match(documentXml, /<w:t xml:space="preserve">JShotz mode: <\/w:t>/);
  const relationships = new TextDecoder().decode(entries.get('word/_rels/document.xml.rels'));
  assert.match(relationships, /styles\.xml/);
  assert.match(relationships, /settings\.xml/);
  assert.match(relationships, /rId4.*header1\.xml/);
  assert.match(relationships, /rId5.*footer1\.xml/);
  const headerXml = new TextDecoder().decode(entries.get('word/header1.xml'));
  assert.match(headerXml, /w:jc w:val="right"/);
  assert.match(headerXml, /w:instr=" PAGE "/);
  assert.match(headerXml, /w:instr=" NUMPAGES "/);
  assert.match(new TextDecoder().decode(entries.get('word/footer1.xml')), /Captured by Jobin&apos;s Screenshots/);
  const coreXml = new TextDecoder().decode(entries.get('docProps/core.xml'));
  assert.match(coreXml, /JShotz evidence/);
  assert.match(coreXml, /<cp:category>Internal<\/cp:category>/);
  assert.match(coreXml, /<cp:contentStatus>Internal<\/cp:contentStatus>/);
  assert.match(
    new TextDecoder().decode(entries.get('docProps/custom.xml')),
    /name="Classification"><vt:lpwstr>Internal<\/vt:lpwstr>/
  );
});

test('keeps relationship IDs unique in large screenshot documents', () => {
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
  const pages = Array.from({ length: 300 }, (_, index) => ({
    title: `Screenshot ${index + 1}`,
    url: `https://example.test/${index + 1}`,
    time: '2026-10-03 06:10 UTC',
    width: 1,
    height: 1,
    jpeg
  }));
  const entries = zipEntries(buildDocx(pages));
  const decoder = new TextDecoder();
  const documentXml = decoder.decode(entries.get('word/document.xml'));
  const relationshipsXml = decoder.decode(entries.get('word/_rels/document.xml.rels'));
  const relationshipIds = [...relationshipsXml.matchAll(/<Relationship Id="(rId\d+)"/g)]
    .map((match) => match[1]);
  const referencedIds = [...documentXml.matchAll(/(?:r:embed|r:id)="(rId\d+)"/g)]
    .map((match) => match[1]);

  assert.equal(new Set(relationshipIds).size, relationshipIds.length);
  for (const relationshipId of referencedIds) {
    assert.equal(relationshipIds.filter((id) => id === relationshipId).length, 1);
  }
});

test('removes characters that are illegal in Office Open XML text', () => {
  const bytes = buildDocx([{
    title: 'Page\u0000 title\ufffe',
    note: 'A\u0007 note\uffff',
    url: 'https://example.test/\u0001path',
    time: '2026-09-14\u0008',
    width: 1,
    height: 1,
    jpeg: Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])
  }]);
  const documentXml = new TextDecoder().decode(zipEntries(bytes).get('word/document.xml'));

  assert.doesNotMatch(documentXml, /[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u);
  assert.match(documentXml, /Page title \[A note\]/);
});

test('renders screenshot notes in PDF headings', () => {
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
  const pdf = buildPdf([{
    title: 'Sign in',
    note: 'Use the shared account',
    url: 'https://example.test/login',
    time: '2026-09-13 10:00 UTC',
    width: 1,
    height: 1,
    jpeg,
    apiRows: []
  }]);

  const pdfText = Buffer.from(pdf).toString('latin1');
  assert.match(pdfText, /Sign in \[Use the shared account\]/);
  assert.match(pdfText, /Captured by Jobin's Screenshots/);
  assert.match(pdfText, /Page 1 of 1/);
});

test('highlights the action description in yellow with bold black text in PDF and Word', () => {
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
  const page = {
    title: 'Sign in',
    url: 'https://example.test/login',
    time: '2026-09-13 10:00 UTC',
    action: 'click "Continue"',
    width: 1,
    height: 1,
    jpeg,
    apiRows: []
  };

  const pdfText = Buffer.from(buildPdf([page])).toString('latin1');
  assert.match(pdfText, /q 1 0\.92 0\.23 rg [\d.]+ [\d.]+ [\d.]+ [\d.]+ re f Q/);
  assert.match(pdfText, /\/F1 10 Tf 0 0 0 rg[^\n]*Action performed: click "Continue"/);

  const documentXml = new TextDecoder().decode(zipEntries(buildDocx([page])).get('word/document.xml'));
  assert.match(
    documentXml,
    /<w:b\/><w:color w:val="000000"\/><w:sz w:val="20"\/><w:highlight w:val="yellow"\/><\/w:rPr><w:t xml:space="preserve">Action performed: click &quot;Continue&quot;/
  );

  const withoutAction = Buffer.from(buildPdf([{ ...page, action: '' }])).toString('latin1');
  assert.doesNotMatch(withoutAction, /Action performed/);
});

test('builds a 300-page PDF without dropping buffered screenshots', () => {
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
  const pages = Array.from({ length: 300 }, (_, index) => ({
    title: `Screenshot ${index + 1}`,
    url: `https://example.test/${index + 1}`,
    time: '2026-10-05 10:00 UTC',
    width: 1,
    height: 1,
    jpeg,
    apiRows: []
  }));
  const pdfText = Buffer.from(buildPdf(pages)).toString('latin1');

  assert.match(pdfText, /\/Count 300\b/);
  assert.equal((pdfText.match(/\/Subtype \/Image/g) || []).length, 300);
});

const completeHeaders = [
  'Request URL: https://example.test/api/orders',
  'Origin: https://example.test',
  'Referer: https://example.test/checkout',
  '',
  'Request headers:',
  'Accept: application/json',
  'Authorization: Bearer abc123',
  'Cookie: session=xyz; theme=dark',
  'User-Agent: JShotz-Test/1.0',
  '',
  'Response headers:',
  'HTTP/1.1 200 OK',
  'Content-Type: application/json',
  'Set-Cookie: session=new; HttpOnly',
  'X-Request-Id: req-42'
].join('\n');

test('shows the complete request and response headers in the PDF and Word API tables', () => {
  const page = {
    title: 'Orders',
    width: 1,
    height: 1,
    jpeg: Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]),
    apiRows: [{
      name: 'GET /api/orders\n[200]',
      origin: 'Request URL: https://example.test/api/orders',
      headers: completeHeaders,
      payload: '(no request body)',
      response: '{"orders":[]}',
      outcome: 'success'
    }]
  };

  const pdfText = Buffer.from(buildPdf([page])).toString('latin1');
  assert.match(pdfText, /\(Headers\)/);
  // Names are set in bold Verdana (F4) and their values in regular Verdana (F3), both black.
  assert.match(pdfText, /\/F4 7\.5 Tf \(Set-Cookie:\) Tj \/F3 7\.5 Tf \( session=new; HttpOnly\) Tj/);
  assert.match(pdfText, /\/F4 7\.5 Tf \(X-Request-Id:\) Tj \/F3 7\.5 Tf \( req-42\) Tj/);
  assert.match(pdfText, /\/F4 7\.5 Tf \(Authorization:\) Tj \/F3 7\.5 Tf \( Bearer abc123\) Tj/);
  assert.match(pdfText, /\/F4 7\.5 Tf \("orders":\) Tj \/F3 7\.5 Tf \(\[\]\}\) Tj/);
  assert.match(pdfText, /\/BaseFont \/Verdana-Bold/);
  assert.match(pdfText, /BT 0 0 0 rg 1 0 0 1 [\d.]+ [\d.]+ Tm \/F4 7\.5 Tf \(Request headers:\)/);

  const documentXml = new TextDecoder().decode(zipEntries(buildDocx([page])).get('word/document.xml'));
  assert.match(documentXml, /Request headers:/);
  assert.match(documentXml, /Response headers:/);
  assert.ok(documentXml.includes('<w:br/>'), 'each header sits on its own line');
  const boldName = /<w:rFonts w:ascii="Verdana"[^>]*\/><w:b\/><w:color w:val="000000"\/><w:sz w:val="16"\/><\/w:rPr><w:t xml:space="preserve">X-Request-Id:<\/w:t><\/w:r>/;
  const regularValue = /<w:rFonts w:ascii="Verdana"[^>]*\/><w:color w:val="000000"\/><w:sz w:val="16"\/><\/w:rPr><w:t xml:space="preserve"> req-42<\/w:t>/;
  assert.match(documentXml, boldName);
  assert.match(documentXml, regularValue);
  assert.match(documentXml, /<w:b\/><w:color w:val="000000"\/><w:sz w:val="16"\/><\/w:rPr><w:t xml:space="preserve">&quot;orders&quot;:<\/w:t>/);
  assert.match(documentXml, /Payload:/);
  assert.match(documentXml, /Response:/);
});

test('Mobile API status codes are bold black on green for success and bright red for failure', () => {
  const row = (status) => ({ name: `POST /login\n[${status}]`, payload: '(none)', response: 'ok', statusHighlight: true });
  assert.deepEqual(apiCellLines(row(204), 'name', row(204).name).at(-1), [{ text: '[204]', bold: true, status: 'success' }]);
  assert.equal(apiCellLines(row(401), 'name', row(401).name).at(-1)[0].status, 'failure');
  assert.equal(apiCellLines(row('failed'), 'name', row('failed').name).at(-1)[0].status, 'failure');
  const plain = { name: 'GET /x\n[500]', payload: '', response: '' };
  assert.ok(apiCellLines(plain, 'name', plain.name).flat().every((part) => !part.status), 'other modes keep their styling');

  const page = { title: 'Mobile', width: 1, height: 1, jpeg: Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]), apiRows: [row(200), row(500)] };
  const pdfText = Buffer.from(buildPdf([page])).toString('latin1');
  assert.match(pdfText, /0\.290 0\.871 0\.502 rg [\d.]+ [\d.]+ [\d.]+ [\d.]+ re f/);
  assert.match(pdfText, /1\.000 0\.176 0\.176 rg [\d.]+ [\d.]+ [\d.]+ [\d.]+ re f/);
  const documentXml = new TextDecoder().decode(zipEntries(buildDocx([page])).get('word/document.xml'));
  assert.match(documentXml, /<w:b\/><w:color w:val="000000"\/><w:sz w:val="18"\/><w:shd w:val="clear" w:color="auto" w:fill="4ADE80"\/><\/w:rPr><w:t xml:space="preserve"> \[200\] <\/w:t>/);
  assert.match(documentXml, /w:fill="FF2D2D"\/><\/w:rPr><w:t xml:space="preserve"> \[500\] <\/w:t>/);
});

test('still renders API rows saved before full headers were captured', () => {
  const page = {
    title: 'Older step',
    width: 1,
    height: 1,
    jpeg: Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]),
    apiRows: [{
      name: 'GET /old',
      origin: 'Origin: https://legacy.test',
      payload: '(none)',
      response: 'ok'
    }]
  };
  assert.match(
    Buffer.from(buildPdf([page])).toString('latin1'),
    /\(Origin:\) Tj \/F3 7\.5 Tf \( https:\/\/legacy\.test\) Tj/
  );
  assert.match(
    new TextDecoder().decode(zipEntries(buildDocx([page])).get('word/document.xml')),
    /Origin:<\/w:t>/
  );
});

test('marks header names, JSON keys and form fields as bold and keeps values regular', () => {
  const flat = (text, kind) => styledLines(text, kind).map((line) => line.map((part) => `${part.bold ? '*' : ''}${part.text}`).join('|'));
  assert.deepEqual(flat('Content-Type: application/json\nHTTP/1.1 200 OK\nRequest headers:', 'headers'), [
    '*Content-Type:| application/json',
    'HTTP/1.1 200 OK',
    '*Request headers:'
  ]);
  assert.deepEqual(flat('Referer: https://example.test/a:b', 'headers'), ['*Referer:| https://example.test/a:b']);
  assert.deepEqual(flat('{"a":1,"b":{"c":"x: y"}}', 'body'), ['{|*"a":|1,|*"b":|{|*"c":|"x: y"}}']);
  assert.deepEqual(flat('user=jo&code=123', 'body'), ['*user=|jo&|*code=|123']);
  assert.deepEqual(flat('plain text: kept', 'body'), ['plain text: kept']);
});

test('wraps styled API text without losing characters or styles', () => {
  const lines = styledLines('Authorization: ' + 'x'.repeat(50), 'headers');
  const wrapped = wrapStyled(lines, (text) => text.length * 6, 120);
  assert.ok(wrapped.length > 1);
  assert.equal(wrapped.flat().map((part) => part.text).join('').replace(/\s/g, ''), 'Authorization:' + 'x'.repeat(50));
  assert.equal(wrapped[0][0].bold, true);
  assert.ok(wrapped.slice(1).every((line) => line.every((part) => !part.bold)));
});

test('long headers never move or duplicate the screenshot on its PDF page', () => {
  const pages = [0, 1].map((index) => ({
    title: `Step ${index + 1}`,
    width: 1,
    height: 1,
    jpeg: Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]),
    apiRows: Array.from({ length: 6 }, (_, row) => ({
      name: `Call ${row}`,
      headers: Array.from({ length: 60 }, (_, line) => `X-Header-${line}: ${'value'.repeat(12)}`).join('\n'),
      payload: 'payload',
      response: 'response'
    }))
  }));
  const pdfText = Buffer.from(buildPdf(pages)).toString('latin1');
  assert.equal((pdfText.match(/\/Im0 Do/g) || []).length, pages.length);
  assert.equal((pdfText.match(/\/Subtype \/Image/g) || []).length, pages.length);
});

test('numbers every physical PDF sheet including API continuation pages', () => {
  const pdf = buildPdf([{
    title: 'Network evidence',
    url: 'https://example.test/',
    time: '2026-09-24 10:00 UTC',
    width: 1,
    height: 1,
    jpeg: Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]),
    apiRows: Array.from({ length: 80 }, (_, index) => ({
      name: `Request ${index + 1}`,
      origin: 'https://example.test/',
      payload: 'payload '.repeat(20),
      response: 'response '.repeat(30)
    }))
  }]);

  const pdfText = Buffer.from(pdf).toString('latin1');
  const countMatch = /\/Count (\d+)/.exec(pdfText);
  assert.ok(countMatch);
  const pageCount = Number(countMatch[1]);
  assert.ok(pageCount > 1);
  for (let page = 1; page <= pageCount; page += 1) {
    assert.match(pdfText, new RegExp(`Page ${page} of ${pageCount}`));
  }
});

test('wraps long PDF headings and metadata inside the right margin instead of truncating', () => {
  const title = 'Register for your John Hancock retirement account (Step 3 of 5 - Verify identity) [Clicked "Resend security code" after waiting for the original code to expire]';
  const time = 'Wednesday, 9 October 2026, 10:46:12.345 AM Eastern Daylight Time (UTC-04:00) | Pacific: 7:46:12 AM | India: 8:16:12 PM | London: 3:46:12 PM';
  const url = 'https://registration-uat.johnhancock.com/?appId=1104&returnUrl=' + 'abcdefghij'.repeat(12);
  const pdfText = Buffer.from(buildPdf([{
    title,
    url,
    time,
    width: 1920,
    height: 1080,
    jpeg: Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]),
    apiRows: []
  }])).toString('latin1');

  const shown = [...pdfText.matchAll(/\/(F[12]) ([\d.]+) Tf[^\n]*?Tm \(((?:\\.|[^\\)])*)\) Tj/g)];
  const joined = shown.map((match) => match[3].replace(/\\(.)/g, '$1')).join(' ');
  assert.ok(joined.includes('Resend security code'), 'end of the long title is kept');
  assert.ok(joined.includes('London: 3:46:12 PM'), 'end of the long time line is kept');
  assert.ok(joined.replace(/ /g, '').includes(url.slice(-30)), 'end of the long URL is kept');
  for (const [, font, size, text] of shown) {
    const width = textWidth(text.replace(/\\(.)/g, '$1'), Number(size), font === 'F1');
    assert.ok(width <= 539.01, `"${text}" is ${width}pt wide`);
  }
  assert.match(pdfText, /[1-9][\d.]* Tw 1 0 0 1 28/, 'wrapped lines are justified');

  const image = /q ([\d.]+) 0 0 ([\d.]+) [\d.]+ ([\d.]+) cm \/Im0 Do Q/.exec(pdfText);
  const lowestTextY = Math.min(...[...pdfText.matchAll(/1 0 0 1 28 ([\d.]+) Tm/g)].map((m) => Number(m[1])).filter((y) => y > 100));
  assert.ok(Number(image[3]) + Number(image[2]) < lowestTextY, 'screenshot sits below the wrapped metadata');
});

test('prints bold URL / Time of action / JShotz mode rows without repeating the action or mode', () => {
  const page = {
    title: 'Sign in',
    url: 'https://example.test/login',
    time: '2026-09-13 10:00 UTC',
    mode: 'Tab (viewport only)',
    action: 'click "Continue"',
    width: 1920,
    height: 1080,
    jpeg: Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]),
    apiRows: []
  };

  const pdfText = Buffer.from(buildPdf([page])).toString('latin1');
  for (const label of ['URL:', 'Time of action:', 'JShotz mode:']) {
    assert.match(pdfText, new RegExp(`BT /F1 9 Tf [^\\n]*Tm \\(${label}\\) Tj ET`), `${label} is bold`);
  }
  assert.match(pdfText, /\/F2 9 Tf [^\n]*\(2026-09-13 10:00 UTC\) Tj/);
  assert.match(pdfText, /\/F2 9 Tf [^\n]*\(Tab \\\(viewport only\\\)\) Tj/);
  assert.doesNotMatch(pdfText, /URL of the page/);
  assert.doesNotMatch(pdfText, /10:00 UTC[^\n]*(click|mode)/);

  const documentXml = new TextDecoder().decode(zipEntries(buildDocx([page])).get('word/document.xml'));
  const bold = (label) => new RegExp(`<w:b/><w:color w:val="1A3366"/><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve">${label} </w:t>`);
  for (const label of ['URL:', 'Time of action:', 'JShotz mode:']) assert.match(documentXml, bold(label));
  assert.match(documentXml, /<w:t xml:space="preserve">Tab \(viewport only\)<\/w:t>/);
  assert.match(documentXml, /<w:t xml:space="preserve">2026-09-13 10:00 UTC<\/w:t>/);
});

test('places a widescreen screenshot directly below its time metadata in PDF output', () => {
  const pdf = buildPdf([{
    title: 'Lookup',
    url: 'https://example.test/lookup',
    time: '2026-09-15 10:00 UTC',
    width: 1920,
    height: 1080,
    jpeg: Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]),
    apiRows: []
  }]);

  assert.match(
    Buffer.from(pdf).toString('latin1'),
    /q 539\.00 0 0 303\.19 28\.00 426\.81 cm \/Im0 Do Q/
  );
});

test('places a responsive capture part at a readable width in PDF output', () => {
  const pdf = buildPdf([{
    title: 'Unlock your account (part 1 of 3)',
    url: 'https://example.test/account-unlock',
    time: '2026-09-17 10:00 UTC',
    width: 329,
    height: 300,
    jpeg: Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]),
    apiRows: []
  }]);

  assert.match(
    Buffer.from(pdf).toString('latin1'),
    /q 539\.00 0 0 491\.49 28\.00 238\.51 cm \/Im0 Do Q/
  );
});

test('uses the printable A4 width for a full-page part in Word output', () => {
  const bytes = buildDocx([{
    title: 'Register your retirement account (part 1 of 3)',
    url: 'https://example.test/register',
    time: '2026-09-21 16:35 UTC',
    width: 1200,
    height: 1300,
    jpeg: Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])
  }]);
  const documentXml = new TextDecoder().decode(zipEntries(bytes).get('word/document.xml'));

  assert.match(documentXml, /wp:extent cx="6645910" cy="7199736"/);
  assert.match(documentXml, /w:pgSz w:w="11906" w:h="16838"/);
});