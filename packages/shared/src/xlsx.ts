// 엑셀(.xlsx) 첫 시트를 칸 글자 표로 읽어요(12/14, 고객 자료 넣기). 브라우저(분장표 올리기)와 서버 명령(운영 자료·정답률 키트)이 같이 써요.
// - 의존성 없이 ZIP 목차와 시트 XML만 읽어요. 압축 풀기는 표준 DecompressionStream('deflate-raw')예요(브라우저·Node 24 둘 다 있어요).
// - 압축 폭탄·XML 폭탄을 막아요: 파일·풀린 크기·파일 수·행·칸에 한도가 있고, DOCTYPE이 있으면 읽지 않아요.
// - 수식은 엑셀이 저장해 둔 값만 읽어요(계산하지 않아요). 날짜 서식 칸은 2026-10-31 꼴로 바꿔요.
// - 읽은 표는 메모리에서만 다뤄요. 칸 값은 오류 글에 싣지 않아요(이름이 든 칸일 수 있어요).

export const XLSX_MAX_BYTES = 5_000_000;
/** 풀린 크기 한도(파일 하나·모두). 분장표·회의실 표는 이보다 훨씬 작아요. */
const MAX_ENTRY_BYTES = 30_000_000;
const MAX_TOTAL_BYTES = 60_000_000;
const MAX_ENTRIES = 2_000;
export const XLSX_MAX_ROWS = 5_000;
export const XLSX_MAX_COLS = 100;

export class XlsxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XlsxError';
  }
}
const bad = (why: string) => new XlsxError(`엑셀 파일을 읽지 못했어요. ${why}`);

/** 파일 앞 4바이트가 ZIP(PK\x03\x04)인지. 엑셀 .xlsx는 ZIP이에요. */
export function looksLikeXlsx(bytes: Uint8Array): boolean {
  return bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
}

const u16 = (b: Uint8Array, at: number) => b[at]! | (b[at + 1]! << 8);
const u32 = (b: Uint8Array, at: number) => (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;

function zipEntries(b: Uint8Array): ZipEntry[] {
  // 끝에서 중앙 목차 끝(EOCD, PK\x05\x06)을 찾아요. 주석은 64KB까지예요.
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 0xffff); i--) {
    if (u32(b, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw bad('엑셀 통합 문서(.xlsx)로 저장해 주세요');
  const count = u16(b, eocd + 10);
  const dirOffset = u32(b, eocd + 16);
  if (count === 0xffff || dirOffset === 0xffffffff) throw bad('파일이 너무 커요');
  if (count > MAX_ENTRIES) throw bad('파일 안 항목이 너무 많아요');
  const out: ZipEntry[] = [];
  let at = dirOffset;
  for (let n = 0; n < count; n++) {
    if (at + 46 > b.length || u32(b, at) !== 0x02014b50) throw bad('파일이 깨졌어요');
    const nameLen = u16(b, at + 28);
    const extraLen = u16(b, at + 30);
    const commentLen = u16(b, at + 32);
    out.push({
      name: new TextDecoder().decode(b.subarray(at + 46, at + 46 + nameLen)),
      method: u16(b, at + 10),
      compressedSize: u32(b, at + 20),
      size: u32(b, at + 24),
      offset: u32(b, at + 42),
    });
    at += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function inflateRaw(data: Uint8Array, limit: number): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel();
      throw bad('풀린 크기가 너무 커요');
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

class Zip {
  private readonly entries: Map<string, ZipEntry>;
  private used = 0;
  constructor(private readonly b: Uint8Array) {
    this.entries = new Map(zipEntries(b).map((e) => [e.name, e]));
  }
  has(name: string) {
    return this.entries.has(name);
  }
  async text(name: string): Promise<string | null> {
    const e = this.entries.get(name);
    if (!e) return null;
    if (e.size > MAX_ENTRY_BYTES) throw bad('풀린 크기가 너무 커요');
    const at = e.offset;
    if (at + 30 > this.b.length || u32(this.b, at) !== 0x04034b50) throw bad('파일이 깨졌어요');
    const start = at + 30 + u16(this.b, at + 26) + u16(this.b, at + 28);
    const raw = this.b.subarray(start, start + e.compressedSize);
    let data: Uint8Array;
    if (e.method === 0) data = raw;
    else if (e.method === 8) data = await inflateRaw(raw, MAX_ENTRY_BYTES);
    else throw bad('지원하지 않는 압축 방식이에요');
    this.used += data.length;
    if (this.used > MAX_TOTAL_BYTES) throw bad('풀린 크기가 너무 커요');
    const xml = new TextDecoder().decode(data);
    // 엔티티 확장 폭탄을 막아요. 엑셀이 만든 XML에는 DOCTYPE이 없어요.
    if (/<!DOCTYPE/i.test(xml)) throw bad('파일 안에 허용하지 않는 선언이 있어요');
    return xml;
  }
}

const ENTITY: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
export function xmlText(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_, e: string) => {
    if (e[0] !== '#') return ENTITY[e]!;
    const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

/** <si>·<is> 안의 글자: <t>를 모두 이어요(서식 조각 <r><t>도). 발음 표시(<rPh>)는 빼요. */
function runText(inner: string): string {
  const noPhonetic = inner.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let out = '';
  for (const m of noPhonetic.matchAll(/<t(?:\s[^>]*)?\/>|<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) out += xmlText(m[1] ?? '');
  return out;
}

const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

/** 첫 시트 경로: workbook.xml의 첫 <sheet> → 관계 파일의 대상. 못 찾으면 sheet1이에요. */
async function firstSheetPath(zip: Zip): Promise<string> {
  const wb = await zip.text('xl/workbook.xml');
  const rels = await zip.text('xl/_rels/workbook.xml.rels');
  const sheetTag = wb ? /<sheet\b[^>]*>/.exec(wb)?.[0] : undefined;
  const rid = sheetTag ? attr(sheetTag, 'r:id') : undefined;
  if (rid && rels) {
    for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
      if (attr(m[0], 'Id') !== rid) continue;
      const target = attr(m[0], 'Target') ?? '';
      const path = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
      if (zip.has(path)) return path;
    }
  }
  if (zip.has('xl/worksheets/sheet1.xml')) return 'xl/worksheets/sheet1.xml';
  throw bad('시트를 찾지 못했어요');
}

/** 날짜로 보이는 서식 번호. 기본 날짜 서식과 한국어판 날짜 서식(27~36·50~58)이에요. */
const BUILTIN_DATE = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

/** styles.xml의 cellXfs 차례마다 날짜 서식인지 */
async function dateStyles(zip: Zip): Promise<boolean[]> {
  const xml = await zip.text('xl/styles.xml');
  if (!xml) return [];
  const custom = new Map<number, string>();
  for (const m of xml.matchAll(/<numFmt\b[^>]*>/g)) custom.set(Number(attr(m[0], 'numFmtId')), xmlText(attr(m[0], 'formatCode') ?? ''));
  const isDateCode = (code: string) => /[ymd]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, ''));
  const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml)?.[1] ?? '';
  return [...xfs.matchAll(/<xf\b[^>]*>/g)].map((m) => {
    const id = Number(attr(m[0], 'numFmtId') ?? 0);
    return BUILTIN_DATE.has(id) || (custom.has(id) && isDateCode(custom.get(id)!));
  });
}

/** 엑셀 날짜 일련번호 → 2026-10-31(1900 날짜 체계). 시각은 버려요. */
export function excelSerialDate(serial: number): string {
  return new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000).toISOString().slice(0, 10);
}

/** "AB12" → 27(0부터) */
function columnIndex(ref: string): number {
  let n = 0;
  for (const ch of ref) {
    const c = ch.charCodeAt(0);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
}

/** 엑셀이 0.1+0.2처럼 남긴 꼬리를 떼요(15자리). */
const plainNumber = (v: string) => {
  const n = Number(v);
  return Number.isFinite(n) ? String(Number(n.toPrecision(15))) : v;
};

/**
 * .xlsx 첫 시트를 칸 글자 표로 읽어요. 모두 빈 줄과 끝의 빈 칸은 버려요(CSV 읽기와 같아요: 빈 줄은 세지 않아요).
 * 칸 값은 오류에 싣지 않아요.
 */
export async function readXlsxTable(bytes: Uint8Array): Promise<string[][]> {
  if (bytes.length > XLSX_MAX_BYTES) throw bad(`${XLSX_MAX_BYTES / 1_000_000}MB까지 받아요`);
  if (!looksLikeXlsx(bytes)) throw bad('엑셀 통합 문서(.xlsx)로 저장해 주세요(옛 .xls는 못 읽어요)');
  const zip = new Zip(bytes);
  const sheetXml = await zip.text(await firstSheetPath(zip));
  if (!sheetXml) throw bad('시트를 찾지 못했어요');
  const shared: string[] = [];
  const sst = await zip.text('xl/sharedStrings.xml');
  if (sst) for (const m of sst.matchAll(/<si\b[^>]*\/>|<si\b[^>]*>([\s\S]*?)<\/si>/g)) shared.push(runText(m[1] ?? ''));
  const dates = await dateStyles(zip);

  const rows: string[][] = [];
  const data = /<sheetData\b[^>]*>([\s\S]*?)<\/sheetData>/.exec(sheetXml)?.[1] ?? '';
  for (const rm of data.matchAll(/<row\b[^>]*\/>|<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = [];
    let next = 0;
    for (const cm of (rm[1] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const tag = cm[1] ?? '';
      const body = cm[2] ?? '';
      const ref = attr(` ${tag}`, 'r');
      const col = ref ? columnIndex(ref) : next;
      next = col + 1;
      if (col >= XLSX_MAX_COLS) throw bad(`칸은 ${XLSX_MAX_COLS}개까지 받아요`);
      const type = attr(` ${tag}`, 't') ?? 'n';
      const v = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let value = '';
      if (type === 's') value = v === undefined ? '' : (shared[Number(v)] ?? '');
      else if (type === 'inlineStr') value = runText(/<is\b[^>]*>([\s\S]*?)<\/is>/.exec(body)?.[1] ?? '');
      else if (type === 'str' || type === 'e') value = type === 'e' ? '' : xmlText(v ?? '');
      else if (type === 'b') value = v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : '';
      else if (v !== undefined) {
        const style = Number(attr(` ${tag}`, 's') ?? 0);
        value = dates[style] && Number.isFinite(Number(v)) ? excelSerialDate(Number(v)) : plainNumber(v);
      }
      while (cells.length < col) cells.push('');
      cells[col] = value;
    }
    while (cells.length && cells[cells.length - 1]!.trim() === '') cells.pop();
    if (!cells.length) continue;
    rows.push(cells);
    if (rows.length > XLSX_MAX_ROWS) throw bad(`줄은 ${XLSX_MAX_ROWS}개까지 받아요`);
  }
  return rows;
}

/** 칸 글자 표 → CSV(RFC 4180). 분장표·운영 자료 읽기가 그대로 받는 꼴이에요. */
export function tableToCsv(rows: readonly (readonly string[])[]): string {
  const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
  return rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

/** .xlsx면 CSV 글로 바꾸고, 아니면 UTF-8 글로 읽어요(CSV). */
export async function spreadsheetText(bytes: Uint8Array): Promise<string> {
  if (looksLikeXlsx(bytes)) return tableToCsv(await readXlsxTable(bytes));
  return new TextDecoder('utf-8').decode(bytes);
}
