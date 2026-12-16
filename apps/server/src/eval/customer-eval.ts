import type { AiGateway } from '../core/ai/gateway';
import { type ChartRow, parseCsv, pickHeaderRow, readHeader } from '../modules/navi/chart-csv';
import { pickRow, rankRows, topTied } from '../modules/navi/service';

// 고객 자료 정답률 키트(12/14, FDE 3순위). 그 회사 분장표와 그 회사 직원 말투 문장으로 담당 찾기가 몇 개를 맞히는지 재요.
// 지켜야 하는 것(12/14 회의, ADR-10·R13):
// - 고객 쪽 컴퓨터에서만 돌려요. 문장 파일을 개발사로 가져오지 않아요. 결과에는 수와 행 ID만 남겨요. 문장·틀린 예시는 찍지도 저장하지도 않아요.
// - 낱말 규칙(모델 없이 도는 검색)은 늘 재요. AI는 무보관 계약 확인 뒤에만 재요. 문장은 사람이 쓴 글이라 등급 1이에요(게이트웨이가 지켜요).
// - DB·감사·저장이 없어요. 서버가 쓰는 검색(rankRows)과 고르기(pickRow)를 그대로 불러요.

/** 문장 하나의 결과. 문장 글은 여기서 끝나요(보고서에 넘기지 않아요). */
export type Outcome = 'right' | 'choose' | 'wrong' | 'missed';
export const OUTCOME_LABEL: Record<Outcome, string> = {
  right: '맞힘',
  choose: '후보에 있음(직원이 고름)',
  wrong: '다른 행으로 감',
  missed: '못 찾음',
};

export interface Question {
  text: string;
  /** 정답 행 ID. null이면 "분장표에 없는 질문"(어느 행도 고르지 않아야 맞아요). */
  expect: string | null;
}

export interface QuestionResult {
  expect: string | null;
  rule: Outcome;
  ai?: Outcome;
  /** AI 고르기에 걸린 시간(ms). 모델을 부르지 않았으면(AI를 안 돌렸거나 후보가 없음) 없어요. */
  aiMs?: number;
}

export class CustomerEvalError extends Error {}

const Q_LABELS = { text: '질문', expect: '정답 행 ID' } as const;
const Q_ALIASES = {
  text: ['문장', '물어본 말', '직원 질문', '질문 문장', 'question', 'text'],
  expect: ['정답', '정답 업무 코드', '정답 행', '정답 업무', '업무 코드', '행 ID', 'expect', 'answer'],
} as const;
const NONE_WORDS = new Set(['', '없음', '-', 'none', '해당 없음', '모름']);
export const QUESTIONS_MAX = 2_000;

/** 질문 파일(엑셀에서 바꾼 CSV 글)을 읽어요. 오류에는 문장을 싣지 않아요. */
export function readQuestions(csvText: string, rowIds: ReadonlySet<string>): { questions: Question[]; unknownExpect: number } {
  const all = parseCsv(csvText);
  if (!all || all.length < 2) throw new CustomerEvalError('질문 파일을 읽지 못했어요. "질문"·"정답 행 ID" 칸이 있는 엑셀이나 CSV로 주세요');
  const skip = pickHeaderRow(all, Q_LABELS, Q_ALIASES);
  const read = readHeader(all[skip]!, Q_LABELS, Q_ALIASES, ['text', 'expect']);
  if (read.missing.length) throw new CustomerEvalError(`질문 파일에 ${read.missing.join('·')} 칸이 없어요`);
  const ti = read.columns.indexOf('text');
  const ei = read.columns.indexOf('expect');
  const questions: Question[] = [];
  let unknownExpect = 0;
  for (const cells of all.slice(skip + 1)) {
    const text = (cells[ti] ?? '').normalize('NFC').trim();
    if (!text) continue;
    const raw = (cells[ei] ?? '').normalize('NFC').trim();
    const expect = NONE_WORDS.has(raw.toLowerCase()) ? null : raw.toUpperCase();
    // 분장표에 없는 행 ID를 정답으로 적은 문장은 재지 않고 수만 알려요(파일 실수예요).
    if (expect && !rowIds.has(expect)) {
      unknownExpect += 1;
      continue;
    }
    questions.push({ text, expect });
    if (questions.length > QUESTIONS_MAX) throw new CustomerEvalError(`질문은 ${QUESTIONS_MAX}개까지 재요`);
  }
  if (!questions.length) throw new CustomerEvalError('잴 질문이 없어요');
  return { questions, unknownExpect };
}

/** 고른 행(null = 고르지 않음)과 후보로 결과를 정해요. */
function outcomeOf(expect: string | null, picked: string | null, candidateIds: readonly string[]): Outcome {
  if (expect === null) return picked === null ? 'right' : 'wrong';
  if (picked === expect) return 'right';
  if (picked !== null) return 'wrong';
  return candidateIds.includes(expect) ? 'choose' : 'missed';
}

/** 문장마다 낱말 규칙(과 AI)으로 담당 행을 골라요. 동시에 4개씩 AI를 불러요. */
export async function runCustomerEval(rows: readonly ChartRow[], questions: readonly Question[], gateway: AiGateway | null): Promise<QuestionResult[]> {
  const stored = rows.map((r) => ({ ...r, revisedOn: r.revisedOn ?? '' }));
  const out: QuestionResult[] = [];
  const jobs: (() => Promise<void>)[] = [];
  for (const q of questions) {
    const candidates = rankRows(q.text, stored);
    const ids = candidates.map((c) => c.row.id);
    const tied = topTied(candidates);
    // 서버와 같아요: 근거 점수를 넘은 1등이 하나일 때만 고르고, 동점이면 직원이 칩으로 골라요.
    const rulePick = tied.length === 1 ? tied[0]!.row.id : null;
    const result: QuestionResult = { expect: q.expect, rule: outcomeOf(q.expect, rulePick, tied.length > 1 ? tied.map((t) => t.row.id) : ids) };
    out.push(result);
    if (!gateway) continue;
    jobs.push(async () => {
      const started = performance.now();
      if (!candidates.length) {
        // 후보가 없으면 서버도 모델을 부르지 않아요.
        result.ai = outcomeOf(q.expect, null, ids);
        return;
      }
      const picked = await pickRow(gateway, q.text, candidates).catch(() => ({ index: null, ai: false }));
      result.aiMs = Math.round(performance.now() - started);
      result.ai = outcomeOf(q.expect, picked.index === null ? null : (candidates[picked.index]?.row.id ?? null), ids);
    });
  }
  for (let i = 0; i < jobs.length; i += 4) await Promise.all(jobs.slice(i, i + 4).map((j) => j()));
  return out;
}

export interface SideSummary {
  counts: Record<Outcome, number>;
}
export interface CustomerSummary {
  total: number;
  /** 분장표에 없는 질문 수 */
  outOfChart: number;
  rule: SideSummary;
  ai: SideSummary | null;
  /** AI 지연(ms): 가운데 값·느린 쪽 90% */
  latency: { median: number; p90: number } | null;
  /** 낱말 규칙이 맞히지 못한 문장이 많은 정답 행(행 ID와 수만) */
  weakRows: { rowId: string; total: number; ruleRight: number; aiRight: number | null }[];
}

const zero = (): Record<Outcome, number> => ({ right: 0, choose: 0, wrong: 0, missed: 0 });
const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;

export function summarize(results: readonly QuestionResult[]): CustomerSummary {
  const rule = zero();
  const ai = zero();
  const ran = results.some((r) => r.ai !== undefined);
  const perRow = new Map<string, { total: number; ruleRight: number; aiRight: number }>();
  for (const r of results) {
    rule[r.rule] += 1;
    if (r.ai) ai[r.ai] += 1;
    if (!r.expect) continue;
    const row = perRow.get(r.expect) ?? { total: 0, ruleRight: 0, aiRight: 0 };
    row.total += 1;
    if (r.rule === 'right') row.ruleRight += 1;
    if (r.ai === 'right') row.aiRight += 1;
    perRow.set(r.expect, row);
  }
  const ms = results
    .map((r) => r.aiMs)
    .filter((m): m is number => m !== undefined)
    .sort((a, b) => a - b);
  return {
    total: results.length,
    outOfChart: results.filter((r) => r.expect === null).length,
    rule: { counts: rule },
    ai: ran ? { counts: ai } : null,
    latency: ms.length ? { median: quantile(ms, 0.5), p90: quantile(ms, 0.9) } : null,
    weakRows: [...perRow.entries()]
      .filter(([, v]) => v.ruleRight < v.total)
      .map(([rowId, v]) => ({ rowId, total: v.total, ruleRight: v.ruleRight, aiRight: ran ? v.aiRight : null }))
      .sort((a, b) => a.ruleRight / a.total - b.ruleRight / b.total || a.rowId.localeCompare(b.rowId)),
  };
}

const pct = (n: number, total: number) => `${n}/${total} (${total ? Math.round((n / total) * 100) : 0}%)`;

/** 마크다운 보고서. 수와 행 ID만 있어요(문장·틀린 예시 없음). */
export function renderCustomerReport(s: CustomerSummary, o: { date: string; model: string | null; rows: number; unknownExpect: number }): string {
  const side = (x: SideSummary | null, key: Outcome) => (x ? pct(x.counts[key], s.total) : '안 잼');
  const lines = [
    '# 고객 자료 정답률',
    '',
    `> 잰 날: ${o.date} · 분장표 행 ${o.rows}개 · 질문 ${s.total}개(분장표에 없는 질문 ${s.outOfChart}개) · 모델: ${o.model ?? '안 잼(낱말 규칙만)'}`,
    '> 질문 문장과 틀린 예시는 이 보고서에 넣지 않아요. 수와 행 ID만 있어요.',
    '',
    '| 결과 | 낱말 규칙 | AI |',
    '|---|---|---|',
    ...(['right', 'choose', 'wrong', 'missed'] as const).map((k) => `| ${OUTCOME_LABEL[k]} | ${side(s.rule, k)} | ${side(s.ai, k)} |`),
    '',
  ];
  if (s.latency) lines.push(`AI 고르기 지연: 가운데 ${s.latency.median}ms · 느린 쪽(90%) ${s.latency.p90}ms`, '');
  if (o.unknownExpect) lines.push(`정답 행 ID가 분장표에 없는 질문 ${o.unknownExpect}개는 재지 않았어요. 질문 파일의 정답 칸을 확인해 주세요.`, '');
  lines.push('## 낱말 규칙이 놓친 정답 행', '');
  if (!s.weakRows.length) lines.push('놓친 행이 없어요.');
  else {
    lines.push('| 행 ID | 질문 | 낱말 규칙 맞힘 | AI 맞힘 |', '|---|---|---|---|');
    for (const w of s.weakRows) lines.push(`| ${w.rowId} | ${w.total} | ${w.ruleRight} | ${w.aiRight ?? '안 잼'} |`);
    lines.push('', '놓친 행은 분장표의 "다른 말" 칸에 직원이 실제로 쓰는 말을 더하면 좋아져요(npm run chart:check로 품질 리포트를 같이 봐요).');
  }
  lines.push('');
  return lines.join('\n');
}
