import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { spreadsheetText, XlsxError } from '@one-line-desk/shared';
import { DeskError } from '../src/core/errors';
import { parseChartFile, toCsv } from '../src/modules/navi/chart-csv';
import { chartQuality } from '../src/modules/navi/chart-quality';

// 분장표 넣기 전 점검(12/14, 고객 자료 넣기). 회사가 준 분장표(엑셀 .xlsx 또는 CSV)를 우리 양식으로 읽어 보고 품질 리포트를 보여 줘요.
// DB·서버·AI에 붙지 않고 쓰지도 않아요. 반영은 앱의 S5 분장표 화면(분장표 주인, 확인 시트)으로만 해요.
//
//   npm run chart:check -- <분장표.xlsx|csv>                       읽은 행 수·칸 안내·품질 리포트
//   npm run chart:check -- <분장표.xlsx|csv> --csv <내보낼.csv>   우리 양식 CSV로 바꿔 저장해요(사람 이름 칸은 빠져요)
//
// 화면에는 행 ID와 우리 칸 이름만 찍어요. 사람 이름·연락처로 보이는 값은 찍지 않아요(D9). 파일 경로도 되풀이하지 않아요.

const MAX_BYTES = 5_000_000;
const args = process.argv.slice(2);
const fail = (message: string): never => {
  console.error(`✗ ${message}`);
  process.exit(1);
};
const csvAt = args.indexOf('--csv');
const outPath = csvAt >= 0 ? args[csvAt + 1] : undefined;
if (csvAt >= 0 && !outPath) fail('--csv 뒤에 저장할 파일 경로를 적어 주세요');
const files = args.filter((a, i) => !a.startsWith('--') && i !== csvAt + 1);
if (files.length !== 1 || args.includes('--help')) {
  console.log('npm run chart:check -- <분장표.xlsx|csv> [--csv <우리 양식으로 저장할 경로>]');
  process.exit(files.length === 1 ? 0 : 1);
}

let bytes: Uint8Array;
try {
  if (statSync(files[0]!).size > MAX_BYTES) fail(`파일이 너무 커요(${MAX_BYTES / 1_000_000}MB까지)`);
  bytes = new Uint8Array(readFileSync(files[0]!));
} catch {
  bytes = fail('파일을 읽지 못했어요. 경로를 확인해 주세요');
}

let parsed: ReturnType<typeof parseChartFile>;
try {
  parsed = parseChartFile(await spreadsheetText(bytes));
} catch (e) {
  parsed = fail(e instanceof XlsxError || e instanceof DeskError ? e.message : '분장표를 읽지 못했어요');
}

const { rows, headerNotes } = parsed;
const quality = chartQuality(rows, Date.now());
const warn = quality.filter((q) => q.level === 'warn');
const teams = new Set(rows.map((r) => r.team)).size;
const owners = new Set(rows.map((r) => r.ownerDepartment)).size;
console.log(`분장표 넣기 전 점검: 행 ${rows.length}개 · 담당 팀 ${teams}개 · 주인 부서 ${owners}개`);
console.log('');
if (headerNotes.length) {
  console.log('칸 읽은 방법');
  for (const n of headerNotes) console.log(`  · ${n}`);
  console.log('');
}
console.log(`품질 리포트: 고쳐 주세요 ${warn.length}개 · 알아 두세요 ${quality.length - warn.length}개`);
for (const q of quality) console.log(`  ${q.level === 'warn' ? '✗' : '·'} ${q.text}`);
if (!quality.length) console.log('  ✓ 고칠 곳이 없어요');
if (outPath) {
  writeFileSync(outPath, toCsv(rows), { mode: 0o600 });
  console.log('');
  console.log(`우리 양식 CSV로 저장했어요(행 ${rows.length}개). 앱의 분장표 화면에서 올려 미리 봐요.`);
}
process.exit(warn.length ? 2 : 0);
