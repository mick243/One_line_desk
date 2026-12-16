import { describe, expect, it } from 'vitest';
import { excelSerialDate, looksLikeXlsx, readXlsxTable, spreadsheetText, tableToCsv, XlsxError } from './xlsx';

// 엑셀 읽기(12/14). 작은 ZIP을 시험 안에서 직접 만들어 읽어요(실제 Excel이 만든 파일은 서버 시험 chart-quality.test.ts가 읽어요).

const enc = new TextEncoder();

async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** 아주 작은 ZIP 쓰개(CRC는 읽개가 보지 않아서 0이에요). size를 주면 목차에 그 크기를 적어요(압축 폭탄 흉내). */
async function zip(files: Record<string, string>, opts: { store?: boolean; fakeSize?: number } = {}): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = enc.encode(text);
    const data = opts.store ? raw : await deflateRaw(raw);
    const n = enc.encode(name);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(8, opts.store ? 0 : 8, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, raw.length, true);
    local.setUint16(26, n.length, true);
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true);
    dir.setUint16(10, opts.store ? 0 : 8, true);
    dir.setUint32(20, data.length, true);
    dir.setUint32(24, opts.fakeSize ?? raw.length, true);
    dir.setUint16(28, n.length, true);
    dir.setUint32(42, offset, true);
    parts.push(new Uint8Array(local.buffer), n, data);
    central.push(new Uint8Array(dir.buffer), n);
    offset += 30 + n.length + data.length;
  }
  const dirSize = central.reduce((a, c) => a + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, Object.keys(files).length, true);
  end.setUint16(10, Object.keys(files).length, true);
  end.setUint32(12, dirSize, true);
  end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((a, p) => a + p.length, 0));
  let at = 0;
  for (const p of all) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const WORKBOOK = `<workbook xmlns:r="r"><sheets><sheet name="표" sheetId="1" r:id="rId1"/></sheets></workbook>`;
const RELS = `<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
const STYLES = `<styleSheet><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy&quot;년&quot; m&quot;월&quot; d&quot;일&quot;"/></numFmts>
<cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="49"/></cellXfs></styleSheet>`;
const SHARED = `<sst><si><t>업무명</t></si><si><t xml:space="preserve">재직증명서 </t></si><si><r><t>법인</t></r><r><rPr/><t>카드 &amp; 분실</t></r><rPh><t>ほうじん</t></rPh></si><si/></sst>`;

function sheet(rowsXml: string) {
  return `<worksheet><sheetData>${rowsXml}</sheetData></worksheet>`;
}

async function book(rowsXml: string, extra: Record<string, string> = {}) {
  return zip({
    '[Content_Types].xml': '<Types/>',
    'xl/workbook.xml': WORKBOOK,
    'xl/_rels/workbook.xml.rels': RELS,
    'xl/styles.xml': STYLES,
    'xl/sharedStrings.xml': SHARED,
    'xl/worksheets/sheet1.xml': sheet(rowsXml),
    ...extra,
  });
}

describe('엑셀 읽기(12/14)', () => {
  it('공유 글·서식 조각·인라인 글·수식 값·숫자·참거짓을 칸 글로 읽고, 발음 표시는 빼요', async () => {
    const bytes = await book(
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>담당 팀</t></is></c></row>' +
        '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="str"><f>A1&amp;""</f><v>인사팀</v></c><c r="C2"><v>0.30000000000000004</v></c><c r="D2" t="b"><v>1</v></c></row>' +
        '<row r="3"><c r="A3" t="s"><v>2</v></c><c r="B3" t="e"><v>#N/A</v></c></row>',
    );
    expect(looksLikeXlsx(bytes)).toBe(true);
    expect(await readXlsxTable(bytes)).toEqual([['업무명', '담당 팀'], ['재직증명서 ', '인사팀', '0.3', 'TRUE'], ['법인카드 & 분실']]);
  });

  it('빈 칸은 자리를 지키고, 모두 빈 줄과 끝의 빈 칸은 버려요', async () => {
    const bytes = await book(
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>0</v></c><c r="D1" t="s"><v>3</v></c></row><row r="2"/><row r="4"><c r="B4"><v>7</v></c></row>',
    );
    expect(await readXlsxTable(bytes)).toEqual([
      ['업무명', '', '업무명'],
      ['', '7'],
    ]);
  });

  it('날짜 서식 칸(기본 서식·사용자 서식)은 2026-10-31 꼴로 바꾸고, 글 서식(@) 숫자는 그대로 둬요', async () => {
    const bytes = await book('<row r="1"><c r="A1" s="1"><v>46326</v></c><c r="B1" s="2"><v>46326.75</v></c><c r="C1" s="3"><v>46326</v></c></row>');
    expect(await readXlsxTable(bytes)).toEqual([['2026-10-31', '2026-10-31', '46326']]);
    expect(excelSerialDate(1)).toBe('1899-12-31');
  });

  it('압축하지 않은 ZIP도 읽고, 시트 관계 파일이 없으면 sheet1을 읽어요', async () => {
    const bytes = await zip(
      { 'xl/worksheets/sheet1.xml': sheet('<row><c t="inlineStr"><is><t>a,b "c"</t></is></c><c t="inlineStr"><is><t>둘</t></is></c></row>') },
      { store: true },
    );
    const table = await readXlsxTable(bytes);
    expect(table).toEqual([['a,b "c"', '둘']]);
    expect(tableToCsv(table)).toBe('"a,b ""c""",둘\r\n');
    expect(await spreadsheetText(bytes)).toBe('"a,b ""c""",둘\r\n');
  });

  it('ZIP이 아니면(CSV·옛 .xls) 엑셀로 읽지 않아요. spreadsheetText는 CSV를 UTF-8 글로 돌려줘요', async () => {
    const csv = enc.encode('업무,담당 팀\n재직증명서,인사팀\n');
    expect(looksLikeXlsx(csv)).toBe(false);
    expect(await spreadsheetText(csv)).toBe('업무,담당 팀\n재직증명서,인사팀\n');
    await expect(readXlsxTable(csv)).rejects.toThrow(XlsxError);
    await expect(readXlsxTable(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0]))).rejects.toThrow('옛 .xls는 못 읽어요');
  });

  it('XML 선언 폭탄(DOCTYPE)과 너무 큰 풀린 크기는 읽기 전에 막아요. 오류에는 칸 값이 없어요', async () => {
    const doctype = await book('', { 'xl/worksheets/sheet1.xml': '<!DOCTYPE x [<!ENTITY a "가상 직원 하늘">]><worksheet><sheetData/></worksheet>' });
    await expect(readXlsxTable(doctype)).rejects.toThrow('허용하지 않는 선언');
    const bomb = await zip({ 'xl/worksheets/sheet1.xml': sheet('<row><c><v>1</v></c></row>') }, { fakeSize: 200_000_000 });
    await expect(readXlsxTable(bomb)).rejects.toThrow('풀린 크기가 너무 커요');
    const wide = await book('<row r="1"><c r="DA1"><v>1</v></c></row>');
    await expect(readXlsxTable(wide)).rejects.toThrow('칸은 100개까지');
    const err = await readXlsxTable(doctype).catch((e: Error) => e.message);
    expect(err).not.toContain('하늘');
  });

  it('깨진 ZIP은 "엑셀 파일을 읽지 못했어요"로 멈춰요', async () => {
    const bytes = await book('<row><c><v>1</v></c></row>');
    await expect(readXlsxTable(bytes.slice(0, bytes.length - 30))).rejects.toThrow('엑셀 파일을 읽지 못했어요');
  });
});
