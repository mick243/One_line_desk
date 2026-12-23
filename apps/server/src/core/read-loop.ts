import { GRADE, type ModuleKind } from '@one-line-desk/shared';
import type { z } from 'zod';
import type { AiGateway } from './ai/gateway';
import { TOOLS } from './tool-registry';

// 읽기 도구 고르기(ADR-33 초안, 12/21 임시). AI가 다음에 부를 읽기 도구와 값을 고르고, 서버가 그 도구를 돌려 결과 한 줄을 다시 보여 주는 짧은 고리예요.
// - 도구는 레지스트리(core/tool-registry.ts)에 access 'read'로 적힌 것만이에요. 쓰기 도구는 없어요(ADR-03, R2).
// - 모델은 게이트웨이 structured()로만 불러요(ADR-10). 한 걸음에 한 번, 많아야 maxSteps번이에요.
// - 모델에 다시 보여 주는 결과 한 줄은 서버가 정한 모양(날짜·시각·회의실 이름·수)이에요. 사람 이름·예약자·원문은 넣지 않아요.
// - 모델이 없거나(가짜 공급자) 계약 전·실패면 서버가 정한 순서(fallback)를 그대로 따라가요. 같은 결과 모양이에요.
// - 고른 값은 늘 서버 스키마로 다시 검사하고, 틀리면 그 걸음에서 멈춰요.

export interface ReadStep {
  /** 사람에게 보여 줄 한 줄(서버가 만든 글) */
  line: string;
  found: boolean;
}

export interface ReadTool<A> {
  /** 레지스트리 이름. 읽기 도구여야 해요. */
  name: string;
  /** 모델이 내는 한 걸음 */
  stepSchema: z.ZodType<{ done: boolean } & Partial<A>>;
  /** 모델 값 → 도구 값. 쓸 수 없는 값이면 null이에요(그 걸음에서 멈춰요). */
  accept(raw: Partial<A>): A | null;
  run(args: A): Promise<ReadStep>;
}

export interface ReadLoopResult<A> {
  steps: ReadStep[];
  /** 찾은 걸음의 값 */
  hit?: A;
  /** 모델이 실제로 걸음을 골랐는지("AI가 찾아본 순서") */
  byModel: boolean;
}

export async function runReadLoop<A>(o: {
  gateway: AiGateway;
  module: ModuleKind;
  purpose: string;
  system: string;
  /** 공통 검사를 지난 질문 글과 서버가 정한 오늘·지금 같은 바탕 */
  question: string;
  tool: ReadTool<A>;
  /** 모델 없이 따라갈 순서. 한 걸음에 하나씩 써요. */
  fallback: A[];
  maxSteps: number;
}): Promise<ReadLoopResult<A>> {
  const def = TOOLS.find((t) => t.name === o.tool.name);
  if (!def || def.access !== 'read' || def.module !== o.module) throw new Error(`읽기 도구가 아니에요: ${o.tool.name}`);
  const steps: ReadStep[] = [];
  let byModel = false;
  for (let i = 0; i < o.maxSteps; i += 1) {
    const planned = o.fallback[i];
    let args: A | null = null;
    try {
      const out = await o.gateway.structured({
        module: o.module,
        purpose: o.purpose,
        // 질문 글(사람이 쓴 글)이 들어가서 등급 1이에요. 계약 전에는 게이트웨이가 거절하고 서버 순서를 따라가요.
        grade: GRADE.internal,
        system: o.system,
        input: `${o.question}\n지금까지 찾아본 것:\n${steps.length ? steps.map((s, n) => `${n + 1}. ${s.line}`).join('\n') : '(아직 없음)'}`,
        schema: o.tool.stepSchema,
        fallback: () => (planned ? ({ done: false, ...planned } as { done: boolean } & Partial<A>) : ({ done: true } as { done: boolean } & Partial<A>)),
        effort: 'low',
        maxTokens: 150,
      });
      if (out.done) break;
      args = o.tool.accept(out);
      byModel = o.gateway.modelBacked;
    } catch {
      args = planned ?? null;
    }
    if (!args) break;
    const step = await o.tool.run(args);
    steps.push(step);
    if (step.found) return { steps, hit: args, byModel };
  }
  return { steps, byModel };
}

// ── 여러 도구 읽기 고리(ADR-34 1단계 초안, 12/21 임시) ─────────────────────────
// 홈 채팅 에이전트가 쓰는 고리예요. 한 걸음에 도구 하나와 값을 고르고, 서버가 돌린 결과 한 줄을 다음 걸음에 보여 줘요.
// 도구는 레지스트리의 읽기 도구만, 모델이 없으면 서버가 정한 순서(fallback)예요. 결과 한 줄에는 이름·글이 없어요.

/** 모델이 내는 한 걸음(모든 도구가 같은 모양을 써요). 값은 도구마다 다시 검사해요. */
export interface ToolStep {
  done: boolean;
  tool?: string;
  /** 사용자 질문 글의 한 부분(다른 글은 받지 않아요) */
  query?: string;
  period?: string;
}

export interface LoopTool<A> {
  /** 모델이 부르는 짧은 이름 */
  key: string;
  /** 레지스트리 이름. 읽기 도구여야 해요. */
  registry: string;
  accept(step: ToolStep): A | null;
  run(args: A): Promise<ReadStep>;
}

export async function runToolLoop(o: {
  gateway: AiGateway;
  purpose: string;
  system: string;
  question: string;
  schema: z.ZodType<ToolStep>;
  // 도구마다 값 모양이 달라서 여기서는 unknown으로 다뤄요(accept가 만든 값을 run이 그대로 받아요).
  tools: LoopTool<unknown>[];
  fallback: ToolStep[];
  maxSteps: number;
}): Promise<{ steps: ReadStep[]; byModel: boolean }> {
  for (const t of o.tools) {
    const def = TOOLS.find((d) => d.name === t.registry);
    if (!def || def.access !== 'read') throw new Error(`읽기 도구가 아니에요: ${t.registry}`);
  }
  const steps: ReadStep[] = [];
  const used = new Set<string>();
  let byModel = false;
  let planned = 0;
  for (let i = 0; i < o.maxSteps; i += 1) {
    let step: ToolStep;
    try {
      step = await o.gateway.structured({
        module: 'router',
        purpose: o.purpose,
        grade: GRADE.internal,
        system: o.system,
        input: `${o.question}\n쓸 수 있는 도구: ${o.tools.map((t) => t.key).join(', ')}\n지금까지 찾아본 것:\n${steps.length ? steps.map((s, n) => `${n + 1}. ${s.line}`).join('\n') : '(아직 없음)'}`,
        schema: o.schema,
        fallback: () => o.fallback[planned] ?? { done: true },
        effort: 'low',
        maxTokens: 150,
      });
      if (o.gateway.modelBacked) byModel = true;
      else planned += 1;
    } catch {
      step = o.fallback[planned] ?? { done: true };
      planned += 1;
    }
    if (step.done) break;
    const tool = o.tools.find((t) => t.key === step.tool);
    const args = tool?.accept(step);
    if (!tool || args === null || args === undefined) break;
    // 같은 도구·같은 값을 두 번 부르지 않아요.
    const sig = `${tool.key}:${step.query ?? ''}:${step.period ?? ''}`;
    if (used.has(sig)) break;
    used.add(sig);
    steps.push(await tool.run(args));
  }
  return { steps, byModel };
}
