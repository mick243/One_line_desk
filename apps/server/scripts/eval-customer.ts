import '../src/config';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { kstDate, spreadsheetText, XlsxError } from '@one-line-desk/shared';
import { AnthropicProvider } from '../src/core/ai/anthropic-provider';
import { AiGateway, type LlmProvider } from '../src/core/ai/gateway';
import { GeminiProvider } from '../src/core/ai/gemini-provider';
import type { Queryable } from '../src/core/db';
import { DeskError } from '../src/core/errors';
import { parseChartFile } from '../src/modules/navi/chart-csv';
import { CustomerEvalError, readQuestions, renderCustomerReport, runCustomerEval, summarize } from '../src/eval/customer-eval';

// 고객 자료 정답률 키트(12/14). 그 회사 분장표와 그 회사 말투 질문으로 담당 찾기 정답률을 재요.
//
//   npm run eval:customer -- --chart <분장표.xlsx|csv> --questions <질문.xlsx|csv> [--out <보고서.md>]
//
// - 고객 쪽 컴퓨터에서 돌려요. 질문 파일을 개발사로 보내지 않아요. 화면·보고서에는 수와 행 ID만 나와요(문장·틀린 예시 없음).
// - AI 칸은 서버와 같은 설정일 때만 재요: DESK_AI_PROVIDER + 키 + NO_RETENTION_CONTRACT_CONFIRMED=true. 없으면 낱말 규칙만 재요.
// - DB를 열지 않아요(비용 기록도 남기지 않아요). 질문 파일 형식: "질문"·"정답 행 ID" 칸, 분장표에 없는 질문은 정답 칸에 "없음".

const env = process.env;
const args = process.argv.slice(2);
const fail = (message: string): never => {
  console.error(`✗ ${message}`);
  process.exit(1);
};
const flag = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const chartPath = flag('--chart');
const questionsPath = flag('--questions');
const outPath = flag('--out');
if (!chartPath || !questionsPath || args.includes('--help')) {
  console.log('npm run eval:customer -- --chart <분장표.xlsx|csv> --questions <질문.xlsx|csv> [--out <보고서.md>]');
  process.exit(chartPath && questionsPath ? 0 : 1);
}

/** 파일을 글로 읽어요. 경로는 되풀이하지 않아요. */
async function readSheet(path: string, what: string): Promise<string> {
  try {
    if (statSync(path).size > 5_000_000) fail(`${what} 파일이 너무 커요(5MB까지)`);
    return await spreadsheetText(new Uint8Array(readFileSync(path)));
  } catch (e) {
    return fail(e instanceof XlsxError ? `${what}: ${e.message}` : `${what} 파일을 읽지 못했어요. 경로를 확인해 주세요`);
  }
}

function providerFromEnv(): { provider: LlmProvider; model: string } | null {
  if (env.DESK_AI_PROVIDER === 'anthropic' && env.ANTHROPIC_API_KEY) {
    const model = env.DESK_AI_MODEL ?? 'claude-opus-5-5';
    return { provider: new AnthropicProvider(model), model };
  }
  if (env.DESK_AI_PROVIDER === 'gemini' && env.GEMINI_API_KEY && env.DESK_AI_MODEL) {
    return { provider: new GeminiProvider(env.DESK_AI_MODEL, env.GEMINI_API_KEY, env.GEMINI_BASE_URL || undefined), model: env.DESK_AI_MODEL };
  }
  return null;
}
const noDb: Queryable = { query: async () => ({ rows: [] }) };

let rows: ReturnType<typeof parseChartFile>['rows'];
try {
  rows = parseChartFile(await readSheet(chartPath, '분장표')).rows;
} catch (e) {
  rows = fail(e instanceof DeskError ? `분장표: ${e.message}` : '분장표를 읽지 못했어요');
}
let read: ReturnType<typeof readQuestions>;
try {
  read = readQuestions(await readSheet(questionsPath, '질문'), new Set(rows.map((r) => r.id)));
} catch (e) {
  read = fail(e instanceof CustomerEvalError ? e.message : '질문 파일을 읽지 못했어요');
}

const picked = providerFromEnv();
const contract = env.NO_RETENTION_CONTRACT_CONFIRMED === 'true';
if (picked && !contract) console.error('무보관 계약 확인(NO_RETENTION_CONTRACT_CONFIRMED=true)이 없어 AI 쪽은 재지 않아요. 낱말 규칙만 재요.');
if (!picked) console.error('AI 공급자·키가 없어 낱말 규칙만 재요.');
const gateway = picked && contract ? new AiGateway(picked.provider, true, noDb) : null;

const summary = summarize(await runCustomerEval(rows, read.questions, gateway));
const report = renderCustomerReport(summary, {
  date: kstDate(Date.now()),
  model: gateway ? picked!.model : null,
  rows: rows.length,
  unknownExpect: read.unknownExpect,
});
console.log(report);
if (outPath) {
  writeFileSync(outPath, report, { mode: 0o600 });
  console.error('보고서를 저장했어요(수와 행 ID만 있어요).');
}
