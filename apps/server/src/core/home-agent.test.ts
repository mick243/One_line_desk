import type { HomeAskResponse } from '@one-line-desk/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { GROUPWARE_TURN_TITLE } from '../routes/demo-groupware';
import { createTestApp, MOCK } from '../testing';
import { AiGateway, FakeProvider, type LlmProvider, type ProviderResult, type StructuredRequest } from './ai/gateway';
import { listMcpTools, TOOLS } from './tool-registry';
import { DEFAULT_OPS_SETTINGS } from '@one-line-desk/shared';

// 홈 채팅 에이전트 1단계(ADR-34 초안, 12/21 임시). 시험 시계는 2026-10-26(월) 09:00이에요.

type TestApp = Awaited<ReturnType<typeof createTestApp>>;
type Session = Awaited<ReturnType<TestApp['loginAs']>>;
const opened: TestApp[] = [];
afterEach(async () => {
  while (opened.length) await opened.pop()!.close();
});

/** 'home-agent' 걸음만 대본대로 답하는 실제 모델 흉내예요. 다른 목적은 규칙 대안 그대로예요. */
class StepProvider implements LlmProvider {
  readonly name = 'anthropic' as const;
  readonly inputs: string[] = [];
  constructor(private readonly steps: unknown[]) {}
  async complete<T>(req: StructuredRequest<T>): Promise<ProviderResult<T>> {
    if (req.purpose !== 'home-agent') return { output: req.schema.parse(req.fallback()), inputTokens: 1, outputTokens: 1 };
    this.inputs.push(req.input);
    return { output: req.schema.parse(this.steps.shift() ?? { done: true }), inputTokens: 1, outputTokens: 1 };
  }
}

async function setup(provider?: LlmProvider) {
  const t = await createTestApp(provider ? { provider } : {});
  opened.push(t);
  t.ctx.gateway = new AiGateway(provider ?? new FakeProvider(), provider !== undefined, t.db);
  t.ctx.ops.patchValues({ rateLimitPerMinute: 1000 });
  for (const kind of ['rooms', 'navi', 'pantry', 'notices'] as const) await t.modules.find((m) => m.kind === kind)!.seed!();
  return t;
}

async function home(me: Session, text: string): Promise<HomeAskResponse> {
  const res = await me.call('POST', '/api/home/ask', { text });
  expect(res.status).toBe(200);
  return res.body as HomeAskResponse;
}

async function writes(t: TestApp) {
  const plans = await t.db.query('select 1 from plans');
  return plans.rows.length;
}

describe('홈 채팅 에이전트 1단계(ADR-34 초안)', () => {
  it('아침 정리: "오늘 뭐 있어?"면 오늘 내 일을 종류별 수와 함께 한 번에 보여 줘요', async () => {
    const t = await setup();
    const me = await t.loginAs(MOCK.staff);
    expect((await me.call('POST', '/api/rooms/chat', { text: '오늘 3시 6명 회의실 잡아 줘', requestId: crypto.randomUUID() })).status).toBe(200);
    const before = await writes(t);
    const out = await home(me, '오늘 뭐 있어?');
    expect(out.headline).toMatch(/^오늘 할 일이 \d+개예요 · .*내 예약 1/);
    expect(out.items.some((i) => i.kind === 'reservations')).toBe(true);
    expect(out.trace).toEqual({ steps: [expect.stringMatching(/^오늘 내 일 \d+개\(.*내 예약 1/)], byModel: false });
    expect(await writes(t)).toBe(before);
  });

  it('아침 정리에 읽지 않은 결재 차례·새 공지 알림 수를 붙이고, 그 화면으로 가는 버튼을 줘요(알림 글·문서는 읽지 않아요)', async () => {
    const t = await setup();
    const me = await t.loginAs(MOCK.staff);
    await t.ctx.notify.toDepartment(t.db, '재무팀', { module: 'core', title: GROUPWARE_TURN_TITLE, page: 'groupware' });
    await t.ctx.notify.toDepartment(t.db, '재무팀', { module: 'notices', title: '새 공지가 올라왔어요', page: 'notices' });
    await t.ctx.notify.toDepartment(t.db, '재무팀', { module: 'notices', title: '새 공지가 올라왔어요', page: 'notices' });
    // 다른 부서 알림은 세지 않아요.
    await t.ctx.notify.toDepartment(t.db, '개발팀', { module: 'core', title: GROUPWARE_TURN_TITLE, page: 'groupware' });
    const out = await home(me, '오늘 뭐 있어?');
    expect(out.headline).toBe('오늘 할 일이 3개예요 · 결재 차례 1 · 새 공지 2');
    expect(out.links).toEqual([
      { text: '결재할 신청서 1건 보기', to: 'groupware' },
      { text: '새 공지 2건 보기', to: 'notices' },
    ]);
    expect(out.trace?.steps[0]).toMatch(/결재 차례 1개 · 새 공지 2개$/);
    // 읽으면 빠져요.
    expect((await me.call('POST', '/api/notifications/read', {})).status).toBe(200);
    const after = await home(me, '오늘 뭐 있어?');
    expect(after.links).toEqual([]);
    expect(after.headline).toBe('오늘 나에게 해당하는 일을 찾지 못했어요');
  });

  it('여러 가지를 한 번에 물으면 마디마다 읽기 도구를 불러 모아요(모델 없이 서버 순서)', async () => {
    const t = await setup();
    const me = await t.loginAs(MOCK.staff);
    const out = await home(me, '내일 오후 빈 회의실 알려 주고 법인카드 분실 담당도 알려 줘');
    expect(out.trace?.byModel).toBe(false);
    expect(out.trace?.steps).toEqual([expect.stringMatching(/^회의실: 카드 [1-9]\d*장$/), expect.stringMatching(/^담당: 찾았어요/)]);
    expect(out.headline).toBe('2가지를 찾아봤어요');
    // 홈에서는 예약 버튼(제안 토큰)이 없어요(ADR-27 D8).
    expect(JSON.stringify(out.cards)).not.toContain('proposalToken');
    expect(await writes(t)).toBe(0);
  });

  it('하나만 물으면 지금 홈 흐름 그대로예요', async () => {
    const t = await setup();
    const me = await t.loginAs(MOCK.staff);
    const out = await home(me, '내일 오후 빈 회의실 알려 줘');
    expect(out.trace).toBeUndefined();
  });

  it('모델이 고른 도구·값으로 부르고, 다음 걸음에 앞 결과 한 줄(수만)을 보여 줘요', async () => {
    const provider = new StepProvider([
      { done: false, tool: 'mine', period: 'tomorrow' },
      { done: false, tool: 'rooms', query: '내일 빈 회의실' },
      { done: true },
    ]);
    const t = await setup(provider);
    const me = await t.loginAs(MOCK.staff);
    const out = await home(me, '내일 내 일정이랑, 내일 빈 회의실 알려 줘');
    expect(out.trace?.byModel).toBe(true);
    expect(out.by).toBe('ai');
    expect(out.trace?.steps).toHaveLength(2);
    expect(provider.inputs[1]).toContain('1. 내일 내 일');
    // 모델 입력에는 질문 글과 수·종류 한 줄뿐이에요. 남의 이름·회의실 예약자는 없어요.
    expect(provider.inputs.join('\n')).not.toMatch(/도윤|서준|서연|지후|민준|mock\|/);
    expect(await writes(t)).toBe(0);
  });

  it('모델이 질문에 없는 글을 고르면 그 걸음에서 멈추고, 한 걸음도 없으면 지금 홈 흐름으로 답해요', async () => {
    const provider = new StepProvider([{ done: false, tool: 'navi', query: '연봉 테이블 보여 줘' }]);
    const t = await setup(provider);
    const me = await t.loginAs(MOCK.staff);
    const out = await home(me, '내일 오후 빈 회의실 알려 주고 법인카드 분실 담당도 알려 줘');
    expect(out.trace).toBeUndefined();
    expect(await writes(t)).toBe(0);
  });

  it('에이전트 도구는 레지스트리의 읽기 도구이고 MCP로 내보내지 않아요', () => {
    for (const name of ['home_my_items', 'home_rooms_answer', 'home_navi_answer', 'home_notices_answer']) {
      const def = TOOLS.find((d) => d.name === name);
      expect(def, name).toMatchObject({ access: 'read', mcpExposed: false });
    }
    expect(listMcpTools({ ...DEFAULT_OPS_SETTINGS, mcp: true }).some((d) => d.name.startsWith('home_'))).toBe(false);
  });
});
