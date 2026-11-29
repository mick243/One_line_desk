import { randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import {
  DEFAULT_OPS_SETTINGS,
  hasControlChar,
  LAUNCH_OPS_SETTINGS,
  LOCK_MESSAGE,
  type ModuleKind,
  type OpsSettings,
  recordCutoff,
} from '@one-line-desk/shared';
import { NON_HTML_CSP } from '@one-line-desk/shared/web-headers';
import Fastify, { type FastifyReply, type FastifyServerOptions } from 'fastify';
import { ZodError } from 'zod';
import { type Adapters, createAdapters, withOutboundAdapters } from './adapters';
import type { ServerConfig } from './config';
import type { AppContext } from './context';
import { AnthropicProvider } from './core/ai/anthropic-provider';
import { GeminiProvider } from './core/ai/gemini-provider';
import { AiGateway, FakeProvider, type LlmProvider } from './core/ai/gateway';
import { AccessRecorder } from './core/access-record';
import { AuditLog } from './core/audit';
import { applyMigrations, type Db, migrationState, openDb } from './core/db';
import { DeskError } from './core/errors';
import { FixedActions } from './core/fixed-action';
import { errorSummary, maskedLogger, pathOnly } from './core/logging';
import { Notifier } from './core/notifications';
import { createGuards } from './core/guard';
import type { DeskModule } from './core/module';
import { OpsSettingsStore } from './core/ops-settings';
import { PlanService } from './core/plans';
import { ProposalTokens } from './core/proposal-token';
import { RateLimiter } from './core/rate-limit';
import { Router } from './core/router';
import { SessionStore } from './core/session';
import { registerWebFiles } from './core/web-files';
import { createModules } from './modules';
import { registerAskRoutes } from './routes/ask';
import { registerAuthRoutes } from './routes/auth';
import { registerHomeRoutes } from './routes/home';
import { registerDemoGroupwareRoutes } from './routes/demo-groupware';
import { registerDemoBoardRoutes } from './routes/demo-groupware-board';
import { purgeDemoInbox, registerDemoInboxRoutes } from './routes/demo-inbox';
import { registerPeopleRoutes } from './routes/people';
import { registerAiEvalRoutes } from './routes/ai-eval';
import { registerConfigRoutes, registerHealthRoutes } from './routes/config';
import { registerNotificationRoutes } from './routes/notifications';
import { registerPlanRoutes } from './routes/plans';
import { createFacilitiesDigest } from './core/facilities-digest';

export interface BuildOptions {
  config: ServerConfig;
  /** 시험은 createTestDb()로 만든 DB를 넘겨요. 넘긴 DB는 부르는 쪽이 닫아요. */
  db?: Db;
  adapters?: Adapters;
  provider?: LlmProvider;
  now?: () => number;
  /** 비어 있는 DB에 가상 자료를 넣을지. 기본은 config.seedDemo예요. */
  seed?: boolean;
  logger?: FastifyServerOptions['logger'];
  /** 보관 기간 지우기를 한 시간마다 돌릴지. 시험은 끄고 runRetention()을 직접 불러요. 기본은 켬이에요. */
  retentionTimer?: boolean;
  /** 웹 화면 파일(apps/web/dist) 폴더. 넣으면 서버가 화면도 줘요(운영, 10/29 배포 준비 회의 A3). 개발은 Vite가 줘요. */
  webDir?: string;
}

const RETENTION_EVERY_MS = 60 * 60_000;
const RETENTION_RETRY_MS = 5 * 60_000;
/** 같은 보관 단계가 이만큼 연달아 실패하면 운영자에게 알려요(11/25 자동화 후보 2). 5분 재시도라 대개 15분 안이에요. */
const RETENTION_ALERT_AFTER = 3;
/** 분 단위 일(모듈 minute, 11/25 회의 시작 전 알림)을 도는 간격 */
const MINUTE_MS = 60_000;

export async function buildApp(opts: BuildOptions) {
  const { config } = opts;
  const now = opts.now ?? Date.now;
  const db = opts.db ?? (await openDb(config.databaseUrl));
  // 운영은 앱 시작 적용을 끄고(앱 계정에 표 만들기 권한 없음) 배포 잡이 먼저 적용해요(L-22). 빠진 게 있으면 뜨지 않아요.
  if (config.migrateOnStart) await applyMigrations(db);
  // 아직 적용하지 않은 것이 있으면 뜨지 않아요. 더 새 판이 붙인 기록(앞 판으로 되돌림)은 뜨고 경고만 남겨요(11/11 QA Q1).
  const state = await migrationState(db);
  if (state.pending.length) throw new Error(`아직 적용하지 않은 마이그레이션이 있어요(${state.pending.join(', ')}). npm run db:migrate를 먼저 돌려 주세요`);

  const audit = new AuditLog(db);
  // 운영(production)은 출시 기본값(회의실 쓰기·MCP 끔)에서 시작해요. 개발·시연은 모두 켠 기본값이에요. 바꾼 값은 표에서 읽어요.
  // 운영은 출시 기본값이에요. 시연 배포는 DESK_DEMO_SWITCHES로 고른 스위치만 켜서 시작해요(배포마다 PGlite가 비워져서, 11/4).
  // cafeteria는 깃발이 아니라 모듈 스위치라서 사내 카페 모듈을 '켬'으로 바꿔요(11/6, ADR-29).
  const flags = config.demoSwitches.filter((s) => s !== 'cafeteria');
  const launch: OpsSettings = {
    ...LAUNCH_OPS_SETTINGS,
    ...Object.fromEntries(flags.map((s) => [s, true])),
    modules: { ...LAUNCH_OPS_SETTINGS.modules, ...(config.demoSwitches.includes('cafeteria') ? { cafeteria: 'on' as const } : {}) },
  };
  const ops = new OpsSettingsStore(audit, db, config.production ? launch : DEFAULT_OPS_SETTINGS);
  await ops.load();
  const settings = () => ops.get();
  // AI 공급자(11/3): Anthropic·Gemini 중 하나로 고정해요. 기본은 Anthropic이고, 비우면 모델을 부르지 않아요.
  const provider =
    opts.provider ??
    (config.aiProvider === 'anthropic'
      ? new AnthropicProvider(config.aiModel)
      : config.aiProvider === 'gemini'
        ? new GeminiProvider(config.aiModel, process.env.GEMINI_API_KEY ?? '', process.env.GEMINI_BASE_URL || undefined)
        : new FakeProvider());
  const tokens = new ProposalTokens(config.proposalSecret, now, () => settings().values.proposalTtlSeconds * 1000);
  const adapters = withOutboundAdapters(opts.adapters ?? createAdapters(config), db, now, config.demo);
  // 운영 환경에서 모의 IdP로 뜨면 누구나 운영자로 들어와요. 시연 배포는 DESK_MOCK_LOGIN=true로 드러내 놓고 열어요.
  if (adapters.idp.loginChoices && !config.demo) {
    throw new Error('운영 환경에서는 모의 로그인을 쓸 수 없어요. 실제 IdP 어댑터를 넘기거나, 시연 배포면 DESK_MOCK_LOGIN=true를 넣어 주세요');
  }
  const base: Omit<AppContext, 'guards'> = {
    config,
    db,
    adapters,
    dataAdapters: () => adapters.all(),
    // 카페 판 전용 세션(11/6, ADR-20 예외)은 로그인부터 운영 값 cafeBoardSessionHours(기본 13시간) 뒤 끊겨요. 요청마다 지금 값으로 봐요.
    sessions: new SessionStore(now, () => settings().values.cafeBoardSessionHours * 60 * 60_000),
    audit,
    access: new AccessRecorder(db, now),
    ops,
    rateLimiter: new RateLimiter(now, () => settings().values.rateLimitPerMinute),
    // 하루 AI 호출 상한(운영 값 aiDailyCalls, 11/11 QA Q7): 넘으면 그날은 낱말 규칙으로만 답해요.
    gateway: new AiGateway(provider, config.noRetentionContractConfirmed, db, () => settings().values.aiDailyCalls),
    plans: new PlanService(db, tokens, audit, settings, now),
    fixed: new FixedActions(db, audit, settings, now),
    notify: new Notifier(db, now),
    services: {},
    now,
  };
  const ctx: AppContext = { ...base, guards: createGuards(base) };

  const modules = createModules(ctx);
  for (const module of modules) for (const handler of module.planHandlers ?? []) ctx.plans.register(handler);
  const askModules = new Map(modules.filter((m): m is DeskModule & { kind: ModuleKind } => m.kind !== 'mcp').map((m) => [m.kind, m]));
  const router = new Router(askModules, ctx.gateway, ops, audit, now);

  // 요청 로그에는 방법·경로·상태만 남아요. 쿼리·IP·본문은 로그·오류 응답에 넣지 않아요(R13, L-28 core/logging.ts).
  // additionalProperties: false인 본문에 모르는 칸이 오면 조용히 지우지 않고 400으로 거부해요.
  // 시간 제한(L-17): 요청 30초. 앞단 부하 분산기(보통 60초)보다 연결 유지를 길게 둬서 끊긴 연결로 502가 나지 않게 해요.
  const app = Fastify({
    logger: maskedLogger(opts.logger),
    bodyLimit: 64 * 1024,
    ajv: { customOptions: { removeAdditional: false } },
    trustProxy: config.trustProxy,
    requestTimeout: 30_000,
    connectionTimeout: 35_000,
    keepAliveTimeout: 65_000,
    return503OnClosing: true,
    // 요청 번호(배포 준비 회의 C5): 기본은 프로세스마다 req-1부터 다시 세서 1년 남는 접속기록의 request_id가 겹쳐요.
    // 무작위로 만들고 응답 머리 x-request-id로 돌려줘요. 들어온 요청 번호 머리는 믿지 않아요(꾸민 글이 1년 기록에 들어가지 않게).
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    // 읽지 못하는 주소(%zz 같은)는 기본 오류 글에 주소가 그대로 들어가요. 내용 없이 400으로 답해요(10/29 배포 준비 회의 B5).
    frameworkErrors: (err, req, reply: FastifyReply) => {
      req.log.warn({ msg: 'client-error', code: err.code });
      return reply.code(400).send({ error: 'bad-request', message: '요청 형식이 맞지 않아요' });
    },
  });
  if (state.newer.length)
    app.log.warn({
      msg: 'db-newer-migrations',
      names: state.newer,
      note: '더 새 판이 붙인 마이그레이션 기록이 있어요. 앞 판으로 되돌린 상태예요(장애런북 3절). 새 판을 다시 올리면 이 경고는 없어져요',
    });
  await app.register(cookie, { secret: config.sessionSecret });

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, req, reply) => {
    if (err instanceof DeskError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err.validation || err instanceof ZodError) return reply.code(400).send({ error: 'bad-request', message: '요청 형식이 맞지 않아요' });
    // 본문 해석 실패(400)·형식(415)·크기(413) 같은 요청 쪽 오류는 내용 없이 bad-request로 답하고 경고로만 남겨요.
    if (err.statusCode && err.statusCode < 500) {
      req.log.warn({ msg: 'client-error', statusCode: err.statusCode });
      return reply.code(err.statusCode).send({ error: 'bad-request', message: '요청 형식이 맞지 않아요' });
    }
    req.log.error({ msg: 'server-error', err: errorSummary(err) });
    return reply.code(500).send({ error: 'server-error', message: '지금 처리하지 못했어요' });
  });

  // 없는 주소: 기본 404는 쿼리까지 붙은 주소를 로그(info)와 응답 글에 그대로 넣어요. 경로만 로그에 남고 응답에는 주소가 없어요(B5).
  // /api에 없는 경로는 대개 배포 뒤 옛 화면이 이름이 바뀐 API를 부른 거라 새로 고치라고 해요(D2).
  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({
      error: 'not-found',
      message: pathOnly(req.url).startsWith('/api/') ? '화면이 옛 버전이에요. 새로 고친 뒤 다시 해 주세요' : '찾는 주소가 없어요',
    }),
  );

  // 기본 머리(L-17): 응답을 캐시에 남기지 않고, 형식 추측·주소 넘김을 막아요.
  // 화면 HTML은 web-files.ts가 보안 머리 한 벌을 붙이고, 그 밖의 응답은 문서로 열려도 아무것도 못 불러오게 해요(B1).
  // 요청 번호와 떠 있는 판(build)도 실어요. 웹은 판이 다르면 "새 버전이 있어요"를 띄워요(C5·D1).
  app.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id);
    reply.header('x-desk-build', config.build);
    // 시연(모의 로그인)은 검색에 걸리지 않게 해요(배포 준비 회의 A8·D8).
    if (config.demo) reply.header('x-robots-tag', 'noindex, nofollow');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
    // 요청이 많아요(429, 11/29): 언제 다시 해도 되는지 Retry-After로 알려요. 횟수 창이 1분이라 늦어도 60초 뒤면 풀려요.
    if (reply.statusCode === 429 && !reply.hasHeader('retry-after')) reply.header('retry-after', '60');
    if (!reply.hasHeader('content-security-policy')) reply.header('content-security-policy', NON_HTML_CSP);
  });

  // NUL 같은 제어 문자(줄바꿈·tab 빼고)가 든 본문·쿼리는 어느 경로든 검사·저장 전에 400으로 돌려보내요(QA-10).
  // jsonb 저장이나 응답 머리에서 500이 나지 않게 해요. 브라우저도 같은 규칙으로 보내기를 잠가요.
  app.addHook('preValidation', async (req) => {
    if (hasControlChar(req.body) || hasControlChar(req.query)) throw new DeskError('bad-request', 400, LOCK_MESSAGE.control);
  });

  ctx.dataAdapters = () => [...ctx.adapters.all(), ...modules.flatMap((m) => m.adapters?.() ?? [])];
  registerConfigRoutes(app, ctx, ctx.dataAdapters);
  // 관리자 화면 AI 정답률(11/5 시험, 운영자만)
  registerAiEvalRoutes(app, ctx);
  registerAuthRoutes(app, ctx);
  registerAskRoutes(app, ctx, router);
  registerHomeRoutes(app, ctx, router);
  registerPlanRoutes(app, ctx);
  registerNotificationRoutes(app, ctx);
  registerPeopleRoutes(app, ctx);
  registerDemoInboxRoutes(app, ctx);
  // 시연 전용 가상 그룹웨어 전자결재(11/6 휴가 A안). 시연 설정·가상 근태일 때만 경로가 붙고, 운영은 null(경로 없음)이에요.
  const demoGroupware = registerDemoGroupwareRoutes(app, ctx);
  // 시연 전용 가상 그룹웨어 게시판(11/6 새 공지 알림 대상). 시연 설정일 때만 경로가 붙고, 운영은 null(경로 없음)이에요.
  const demoBoard = registerDemoBoardRoutes(app, ctx);
  for (const module of modules) module.register?.(app);
  // 가상 그룹웨어 화면 주소(/demo/groupware/*)는 시연일 때만 index.html로 답해요(운영은 404).
  if (opts.webDir) registerWebFiles(app, opts.webDir, { demo: demoGroupware !== null || demoBoard !== null });

  if (opts.seed ?? config.seedDemo) {
    for (const module of modules) await module.seed?.();
  }
  for (const module of modules) await module.init?.();

  // 보관 기간 지우기(L-33): 화면을 열지 않아도 지워요. 듣기 시작한 뒤 한 번, 그 뒤 한 시간마다예요.
  // 10/28 사용자 결정: 접속기록(법정 1년) 말고는 모두 7일(RECORD_KEEP_DAYS)이에요. 모듈 기록은 각 모듈 retention이 지워요.
  // 단계마다 따로 잡아서 한 단계가 실패해도 나머지는 지워요. 실패한 단계 이름을 돌려주고 retention-failed를 남겨요(배포 준비 회의 A5).
  const facilitiesDigest = createFacilitiesDigest(ctx);
  let retentionLastOk: number | null = null;
  // 단계마다 연달아 실패한 횟수예요. 성공하면 지워요. 단계 이름만 들고 내용은 없어요.
  const retentionStreak = new Map<string, number>();
  const runRetention = async (): Promise<string[]> => {
    const before = recordCutoff(ctx.now());
    const steps: [string, () => Promise<unknown>][] = [
      ['notifications', () => ctx.notify.purge()],
      ['audit', () => ctx.audit.purge(before)],
      ['plans', () => ctx.plans.purge(before)],
      ['ai-usage', () => ctx.gateway.purgeUsage(before)],
      ['demo-inbox', () => purgeDemoInbox(ctx)],
      // 가상 그룹웨어 문서(서버 메모리, 시연만): 만든 지 7일 지난 것
      ['demo-groupware', async () => demoGroupware?.purge()],
      // 가상 그룹웨어 게시 글(서버 메모리, 시연만): 만든 지 7일 지난 것
      ['demo-board', async () => demoBoard?.purge()],
      ['access-log', () => ctx.access.purge()],
      // 총무 확인 대기 아침 요약(11/25): 근무일 9시대 첫 회차에만 보내고, 나머지 회차는 아무것도 하지 않아요.
      ['facilities-digest', () => facilitiesDigest()],
      // 메모리 정리: 8시간 최대 수명이 지난 세션과 지난 횟수 창이에요.
      [
        'memory',
        async () => {
          const now = ctx.now();
          ctx.rateLimiter.sweep(now);
          ctx.sessions.sweep(now);
        },
      ],
      ...modules.map((m): [string, () => Promise<unknown>] => [`module:${m.kind}`, async () => m.retention?.()]),
    ];
    const failed: string[] = [];
    for (const [step, run] of steps) {
      try {
        await run();
        retentionStreak.delete(step);
      } catch (err) {
        failed.push(step);
        const times = (retentionStreak.get(step) ?? 0) + 1;
        retentionStreak.set(step, times);
        app.log.error({ msg: 'retention-failed', step, times, err: errorSummary(err) });
        // 연달아 실패가 기준에 닿은 회차에 한 번만 알려요. 알림 글에는 단계 이름도 넣지 않아요(어느 단계인지는 로그·ready에 있어요).
        if (times === RETENTION_ALERT_AFTER) {
          app.log.error({ msg: 'retention-stuck', step, times });
          await ctx.notify
            .toRole(ctx.db, 'operator', { module: 'core', title: '보관 기록 지우기가 계속 실패하고 있어요. 장애런북을 봐 주세요', page: 'ops' })
            .catch((e: unknown) => app.log.error({ msg: 'retention-alert-failed', err: errorSummary(e) }));
        }
      }
    }
    // 모든 단계가 지운 마지막 시각이에요. /health/ready에 실어서 감시가 "오래 못 지움"을 알아채요(앞선 회의 A6).
    if (!failed.length) retentionLastOk = ctx.now();
    return failed;
  };

  // 첫 회차는 listen 뒤에 돌려요(앞선 회의 A6). 복원 직후처럼 지울 게 쌓여 있어도 서버가 뜨는 걸 막지 않고,
  // 첫 회차가 끝날 때까지(성공이든 실패든) 받을 준비(/health/ready)가 503이에요. 실패한 단계가 있으면 5분 뒤 다시 돌려요.
  const retentionOn = opts.retentionTimer ?? true;
  let firstRetentionDone = !retentionOn;
  let running: Promise<unknown> | undefined;
  let retentionTimer: NodeJS.Timeout | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  const scheduledRetention = () => {
    // 앞 회차가 아직 돌면 새로 시작하지 않아요. 한 시간 타이머와 5분 재시도가 겹쳐 같은 표를 두 번 지우지 않게요.
    if (running) return;
    running = runRetention()
      .then((failed) => {
        firstRetentionDone = true;
        if (!failed.length) return;
        clearTimeout(retryTimer);
        retryTimer = setTimeout(scheduledRetention, RETENTION_RETRY_MS);
        retryTimer.unref();
      })
      .finally(() => {
        running = undefined;
      });
  };
  if (retentionOn) {
    app.addHook('onListen', async () => scheduledRetention());
    retentionTimer = setInterval(scheduledRetention, RETENTION_EVERY_MS);
    retentionTimer.unref();
  }
  // 분 단위 일(11/25): 모듈 minute(회의 시작 10분 전 알림 등)을 1분마다 불러요. 앞 회차가 아직 돌면 건너뛰고, 실패는 로그만 남겨요.
  let minuteRunning = false;
  const runMinute = async (): Promise<void> => {
    if (minuteRunning) return;
    minuteRunning = true;
    try {
      for (const m of modules) {
        try {
          await m.minute?.();
        } catch (err) {
          app.log.error({ msg: 'minute-failed', step: `module:${m.kind}`, err: errorSummary(err) });
        }
      }
    } finally {
      minuteRunning = false;
    }
  };
  let minuteTimer: NodeJS.Timeout | undefined;
  if (retentionOn) {
    minuteTimer = setInterval(() => void runMinute(), MINUTE_MS);
    minuteTimer.unref();
  }

  registerHealthRoutes(app, ctx, () => ({ done: firstRetentionDone, lastOk: retentionLastOk, failing: [...retentionStreak.keys()].sort() }));

  // 닫을 때(SIGTERM): 돌던 보관 회차가 끝나기를 기다린 뒤 DB를 닫아요(배포 준비 회의 A5).
  app.addHook('onClose', async () => {
    clearInterval(retentionTimer);
    clearInterval(minuteTimer);
    clearTimeout(retryTimer);
    await running;
    if (!opts.db) await db.close();
  });

  return { app, ctx, modules, runRetention, runMinute };
}
