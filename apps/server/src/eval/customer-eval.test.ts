import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spreadsheetText } from '@one-line-desk/shared';
import { describe, expect, it } from 'vitest';
import { AiGateway, type LlmProvider, type ProviderResult, type StructuredRequest } from '../core/ai/gateway';
import type { Queryable } from '../core/db';
import { parseChartFile } from '../modules/navi/chart-csv';
import { CustomerEvalError, readQuestions, renderCustomerReport, runCustomerEval, summarize } from './customer-eval';

// 고객 자료 정답률 키트(12/14). 가상 회사 분장표·질문은 실제 Excel로 만든 파일이에요(fixtures/sample-customer). 실제 모델은 부르지 않아요.

const fixture = (name: string) => new Uint8Array(readFileSync(fileURLToPath(new URL(`./fixtures/sample-customer/${name}`, import.meta.url))));
const noDb: Queryable = { query: async () => ({ rows: [] }) };

async function load(chartName: string) {
  const rows = parseChartFile(await spreadsheetText(fixture(chartName))).rows;
  const questionsCsv = await spreadsheetText(fixture('questions.xlsx'));
  return { rows, questionsCsv, ...readQuestions(questionsCsv, new Set(rows.map((r) => r.id))) };
}

/** 늘 첫 후보를 고르는 가짜 모델. 질문 글이 게이트웨이까지 가는지 세요. */
class FirstChoiceProvider implements LlmProvider {
  readonly name = 'anthropic' as const;
  calls = 0;
  async complete<T>(req: StructuredRequest<T>): Promise<ProviderResult<T>> {
    this.calls += 1;
    expect(req.purpose).toBe('pick-row');
    return { output: req.schema.parse({ choice: '1' }), inputTokens: 1, outputTokens: 1 };
  }
}

describe('고객 자료 정답률 키트(12/14)', () => {
  it('질문 파일: "질문"·"정답 업무 코드" 칸을 읽고, "없음"은 분장표에 없는 질문이에요', async () => {
    const { questions, unknownExpect } = await load('chart-before.xlsx');
    expect(questions).toHaveLength(29);
    expect(questions.filter((q) => q.expect === null)).toHaveLength(2);
    expect(unknownExpect).toBe(0);
  });

  it('분장표에 없는 행 ID를 정답으로 적은 질문은 재지 않고 수만 세요. 칸이 없으면 멈춰요', () => {
    const read = readQuestions('질문,정답\n재직증명서,HR-01\n명함,ZZ-99\n점심,없음\n', new Set(['HR-01']));
    expect(read.questions).toEqual([
      { text: '재직증명서', expect: 'HR-01' },
      { text: '점심', expect: null },
    ]);
    expect(read.unknownExpect).toBe(1);
    expect(() => readQuestions('문장만\n재직증명서\n', new Set())).toThrow(CustomerEvalError);
  });

  it('낱말 규칙: 고치기 전 분장표 18/29 → 품질 리포트대로 고친 분장표 28/29. 다른 행으로 간 질문은 없어요', async () => {
    const before = await load('chart-before.xlsx');
    const after = await load('chart-after.xlsx');
    const b = summarize(await runCustomerEval(before.rows, before.questions, null));
    const a = summarize(await runCustomerEval(after.rows, after.questions, null));
    expect(b.rule.counts).toEqual({ right: 18, choose: 5, wrong: 0, missed: 6 });
    expect(a.rule.counts).toEqual({ right: 28, choose: 1, wrong: 0, missed: 0 });
    expect(b.ai).toBeNull();
    expect(b.latency).toBeNull();
    expect(a.weakRows.map((w) => w.rowId)).toEqual(['SEC-01']);
  });

  it('보고서에는 수와 행 ID만 있어요. 질문 문장·틀린 예시는 없어요(R13)', async () => {
    const { rows, questions, questionsCsv } = await load('chart-before.xlsx');
    const report = renderCustomerReport(summarize(await runCustomerEval(rows, questions, null)), {
      date: '2026-12-14',
      model: null,
      rows: rows.length,
      unknownExpect: 0,
    });
    expect(report).toContain('| 맞힘 | 18/29 (62%) | 안 잼 |');
    expect(report).toContain('| GA-02 | 2 | 0 | 안 잼 |');
    for (const q of questions) expect(report).not.toContain(q.text);
    // 파일에 있던 다른 글(메모 칸)도 없어요.
    expect(questionsCsv).toContain('같이 채워요로 가야 해요');
    expect(report).not.toContain('같이 채워요로 가야 해요');
  });

  it('AI 칸: 무보관 계약 뒤 게이트웨이로 고르기만 불러요(등급 1). 후보가 없는 질문은 모델을 부르지 않고, 지연을 재요', async () => {
    const { rows, questions } = await load('chart-after.xlsx');
    const provider = new FirstChoiceProvider();
    const results = await runCustomerEval(rows, questions, new AiGateway(provider, true, noDb));
    const s = summarize(results);
    expect(s.ai).not.toBeNull();
    const aiTotal = Object.values(s.ai!.counts).reduce((a, n) => a + n, 0);
    expect(aiTotal).toBe(29);
    // 분장표에 없는 두 질문은 후보가 없어서 모델을 부르지 않아요.
    expect(provider.calls).toBe(27);
    expect(results.filter((r) => r.aiMs !== undefined)).toHaveLength(27);
    expect(s.latency).not.toBeNull();
  });

  it('무보관 계약 전에는 게이트웨이가 등급 1을 거절해서 AI 칸도 낱말 규칙과 같은 고르기가 돼요(모델 호출 0)', async () => {
    const { rows, questions } = await load('chart-after.xlsx');
    const provider = new FirstChoiceProvider();
    const results = await runCustomerEval(rows, questions, new AiGateway(provider, false, noDb));
    expect(provider.calls).toBe(0);
    expect(results.every((r) => r.ai === r.rule)).toBe(true);
  });
});
