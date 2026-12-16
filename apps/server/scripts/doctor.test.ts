import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/core/db';
import { createTestDb } from '../src/core/db/test-db';
import { type DoctorDeps, type DoctorItem, doctorMarkdown, formatDoctor, runDoctor, summarize } from './doctor-lib';
import { parseEnvFile, tenantEnvTemplate } from './tenant-lib';

// 설치 전 점검(12/14, npm run tenant -- doctor): 회사 환경에 닿아 읽기만 하고, 값 없이 됨/안 됨·수·고칠 곳만 돌려줘요.

const ISSUER = 'https://idp.example-corp.test/realms/desk';
const ADMIN = 'https://idp.example-corp.test/admin/realms/desk';
const TOKEN = `${ISSUER}/protocol/openid-connect/token`;
const SECRETS = {
  db: 'db-pass-very-secret-77',
  web: 'w'.repeat(40),
  dir: 'd'.repeat(40),
  slack: 'xoxb-slack-token-secret-99',
};

function tenantEnv(over: Record<string, string> = {}): Record<string, string> {
  return {
    ...parseEnvFile(tenantEnvTemplate('t-abc123')),
    PUBLIC_BASE_URL: 'https://desk.example-corp.test',
    DATABASE_URL: `postgres://desk_app:${SECRETS.db}@db.internal/desk?sslmode=verify-full`,
    DESK_MIGRATE_DATABASE_URL: 'postgres://desk_owner:owner-pass@db.internal/desk',
    TRUST_PROXY: '10.0.3.11',
    DESK_IDP_ISSUER: ISSUER,
    DESK_IDP_CLIENT_SECRET: SECRETS.web,
    DESK_IDP_DIRECTORY_CLIENT_SECRET: SECRETS.dir,
    SLACK_BOT_TOKEN: SECRETS.slack,
    ...over,
  };
}

type Route = (init: RequestInit | undefined) => Response | Promise<Response>;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** 잘 맞춘 회사 IdP·Slack. over로 한 곳씩 바꿔요. 부른 주소·방법을 calls에 남겨요. */
function fakeHttp(over: Record<string, Route> = {}) {
  const calls: { url: string; method: string; auth: string }[] = [];
  const routes: Record<string, Route> = {
    [`${ISSUER}/.well-known/openid-configuration`]: () =>
      json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
        token_endpoint: TOKEN,
        jwks_uri: `${ISSUER}/protocol/openid-connect/certs`,
        claims_supported: ['sub', 'acr'],
      }),
    [`${ISSUER}/protocol/openid-connect/certs`]: () =>
      json({
        keys: [
          { kty: 'RSA', use: 'sig' },
          { kty: 'RSA', use: 'enc' },
        ],
      }),
    [TOKEN]: (init) => {
      const auth = String((init?.headers as Record<string, string>)?.authorization ?? '');
      const who = Buffer.from(auth.replace('Basic ', ''), 'base64').toString();
      // 실제 Keycloak 26과 같은 답(12/14 확인): 비밀이 틀려도 unauthorized_client이고 설명 글만 달라요. 없는 앱이면 invalid_client예요.
      const [id] = who.split(':');
      if (who === `one-line-desk-web:${SECRETS.web}`)
        return json({ error: 'unauthorized_client', error_description: 'Client not enabled to retrieve service account' }, 401);
      if (who === `one-line-desk-directory:${SECRETS.dir}`) return json({ access_token: 'svc-token', expires_in: 60 });
      if (id === 'one-line-desk-web' || id === 'one-line-desk-directory')
        return json({ error: 'unauthorized_client', error_description: 'Invalid client or Invalid client credentials' }, 401);
      return json({ error: 'invalid_client', error_description: 'Invalid client or Invalid client credentials' }, 401);
    },
    [`${ADMIN}/users/count`]: () => json(17),
    [`${ADMIN}/groups?briefRepresentation=true&max=200`]: () =>
      json([
        { name: '부서', subGroupCount: 5 },
        { name: '층', subGroupCount: 3 },
        { name: '역할', subGroupCount: 4 },
      ]),
    'https://slack.com/api/auth.test': () => json({ ok: true }, 200, { 'x-oauth-scopes': 'users:read.email,im:write,chat:write' }),
    ...over,
  };
  const http = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET', auth: String((init?.headers as Record<string, string>)?.authorization ?? '') });
    const route = routes[url];
    if (!route) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    return route(init);
  }) as typeof fetch;
  return { http, calls };
}

let testDb: Db;
beforeAll(async () => {
  testDb = await createTestDb();
});
afterAll(async () => {
  await testDb.close();
});

/** 앱 계정(db/roles/app-grants.sql대로)의 권한 확인 줄. 시험 DB는 소유자 계정이고 PostgreSQL 시험은 표가 다른 스키마에 있어서 그대로 읽으면 환경마다 달라요. */
const APP_GRANTS = { has_tables: true, access_insert: true, access_update: false, schema_create: false, owns_tables: false, any_truncate: false };
const DB_FAKES: Record<string, unknown[]> = { pg_stat_ssl: [{ ssl: true }], access_log: [APP_GRANTS] };

/** 시험 DB를 그대로 쓰되 닫지 않아요. sql 안에 key가 있으면 그 줄을 대신 돌려줘요(암호화 여부처럼 시험 DB로 못 만드는 값). */
function deps(opts: { http?: typeof fetch; now?: () => number; fake?: Record<string, unknown[]>; openFails?: unknown } = {}): DoctorDeps {
  return {
    http: opts.http ?? fakeHttp().http,
    now: opts.now ?? Date.now,
    openDb: async () => {
      if (opts.openFails) throw opts.openFails;
      return {
        ...testDb,
        async query<T>(sql: string, params?: unknown[]) {
          const hit = Object.entries({ ...DB_FAKES, ...opts.fake }).find(([key]) => sql.includes(key));
          return hit ? { rows: hit[1] as T[] } : testDb.query<T>(sql, params);
        },
        async close() {},
      };
    },
  };
}

const byId = (items: DoctorItem[]) => Object.fromEntries(items.map((i) => [i.id, i]));

describe('[12/14] 설치 전 점검 · 잘 맞춘 회사', () => {
  it('설정·DB·IdP·Slack을 모두 보고 통과해요(2단계 인증은 IdP에 맡겨서 해당 없음)', async () => {
    const items = await runDoctor(tenantEnv(), deps());
    const r = byId(items);
    expect(Object.keys(r)).toEqual([
      'config',
      'db.connect',
      'db.ssl',
      'db.version',
      'db.migrations',
      'db.grants',
      'clock',
      'idp.discovery',
      'idp.keys',
      'idp.client',
      'idp.directory',
      'idp.mfa',
      'slack',
    ]);
    expect(r.config!.status).toBe('ok');
    expect(r['db.connect']!.status).toBe('ok');
    expect(r['db.ssl']).toMatchObject({ status: 'ok', note: '암호화·인증서·주소 확인' });
    expect(r['db.version']!.note).toContain('btree_gist 설치됨');
    expect(r['db.migrations']).toMatchObject({ status: 'ok', note: '모두 적용됨' });
    expect(r['db.grants']).toMatchObject({ status: 'ok', note: '꼭 필요한 권한만 있어요' });
    expect(r.clock!.status).toBe('ok');
    expect(r['idp.discovery']!.status).toBe('ok');
    expect(r['idp.keys']).toMatchObject({ status: 'ok', note: '서명 키 1개' });
    expect(r['idp.client']).toMatchObject({ status: 'ok', note: '비밀 값이 맞아요' });
    expect(r['idp.directory']).toMatchObject({ status: 'ok', note: '계정 17개 · 부서 그룹 5개 · 층 그룹 3개' });
    expect(r['idp.mfa']!.status).toBe('skip');
    expect(r.slack).toMatchObject({ status: 'ok', note: '봇 권한 3개 확인' });
    expect(summarize(items)).toEqual({ ok: 12, warn: 0, fail: 0, skip: 1 });
  });

  it('읽기만 해요: POST는 토큰 받기와 Slack auth.test뿐이고, 메시지 보내기·관리 API 쓰기는 없어요', async () => {
    const { http, calls } = fakeHttp();
    await runDoctor(tenantEnv(), deps({ http }));
    const posts = calls.filter((c) => c.method !== 'GET').map((c) => c.url);
    expect(new Set(posts)).toEqual(new Set([TOKEN, 'https://slack.com/api/auth.test']));
    expect(calls.some((c) => c.url.includes('chat.postMessage'))).toBe(false);
    expect(calls.filter((c) => c.url.startsWith(ADMIN)).every((c) => c.method === 'GET' && c.auth === 'Bearer svc-token')).toBe(true);
  });

  it('결과표(터미널·마크다운)에 주소·비밀 값·토큰이 없어요', async () => {
    const env = tenantEnv();
    const items = await runDoctor(env, deps());
    const out = formatDoctor('t-abc123', items, '2026-12-14 15:00') + doctorMarkdown('t-abc123', items, '2026-12-14 15:00');
    for (const secret of [...Object.values(SECRETS), 'idp.example-corp.test', 'db.internal', 'desk_app', 'svc-token']) expect(out).not.toContain(secret);
    expect(out).toContain('13개 중 통과 12 · 주의 0 · 실패 0 · 해당 없음 1');
  });
});

describe('[12/14] 설치 전 점검 · 데이터베이스', () => {
  it('DB에 붙지 못하면 오류 코드와 고칠 곳만 말하고, 나머지 DB 항목은 해당 없음이에요', async () => {
    const err = Object.assign(new Error(`password authentication failed for user "desk_app"`), { code: '28P01' });
    const r = byId(await runDoctor(tenantEnv(), deps({ openFails: err })));
    expect(r['db.connect']).toMatchObject({ status: 'fail', note: '28P01', fix: '앱 계정 이름·비밀번호를 확인해 주세요' });
    for (const id of ['db.ssl', 'db.version', 'db.migrations', 'db.grants', 'clock']) expect(r[id]!.status).toBe('skip');
    // DB가 안 돼도 IdP·Slack은 계속 봐요.
    expect(r['idp.discovery']!.status).toBe('ok');
  });

  it('DATABASE_URL을 채우지 않았으면 DB를 열지 않아요(저장소 안 PGlite로 새지 않게)', async () => {
    let opened = 0;
    const d = deps();
    const r = byId(await runDoctor(tenantEnv({ DATABASE_URL: 'postgres://__FILL_ME__' }), { ...d, openDb: async (u) => (opened++, d.openDb(u)) }));
    expect(opened).toBe(0);
    expect(r['db.connect']).toMatchObject({ status: 'fail', fix: 'DATABASE_URL(앱 계정)을 채워 주세요' });
  });

  it('암호화: 안 됐으면 실패, 이 컴퓨터 주소(터널)면 주의, 됐지만 sslmode가 없으면 주의', async () => {
    const plain = byId(
      await runDoctor(tenantEnv({ DATABASE_URL: 'postgres://desk_app:x@db.internal/desk' }), deps({ fake: { pg_stat_ssl: [{ ssl: false }] } })),
    );
    expect(plain['db.ssl']!.status).toBe('fail');
    expect(plain['db.ssl']!.fix).toContain('sslmode=verify-full');

    const tunnel = byId(
      await runDoctor(tenantEnv({ DATABASE_URL: 'postgres://desk_app:x@localhost:15432/desk' }), deps({ fake: { pg_stat_ssl: [{ ssl: false }] } })),
    );
    expect(tunnel['db.ssl']!.status).toBe('warn');

    const noMode = byId(
      await runDoctor(tenantEnv({ DATABASE_URL: 'postgres://desk_app:x@db.internal/desk' }), deps({ fake: { pg_stat_ssl: [{ ssl: true }] } })),
    );
    expect(noMode['db.ssl']).toMatchObject({ status: 'warn', note: '지금은 암호화됐어요' });
  });

  it('PostgreSQL 17 아래는 주의, btree_gist를 못 쓰면 실패예요', async () => {
    const old = byId(
      await runDoctor(tenantEnv(), deps({ fake: { pg_stat_ssl: [{ ssl: true }], server_version_num: [{ v: 160004, installed: true, available: true }] } })),
    );
    expect(old['db.version']).toMatchObject({ status: 'warn', note: 'PostgreSQL 16 · btree_gist 설치됨' });
    const noExt = byId(
      await runDoctor(tenantEnv(), deps({ fake: { pg_stat_ssl: [{ ssl: true }], server_version_num: [{ v: 170002, installed: false, available: false }] } })),
    );
    expect(noExt['db.version']!.status).toBe('fail');
  });

  it('앱 계정 권한: 표 주인(소유자) 계정이면 실패, 표가 아직 없으면 db-init을 먼저 하라는 주의예요', async () => {
    const owner = byId(await runDoctor(tenantEnv(), deps({ fake: { access_log: [{ ...APP_GRANTS, owns_tables: true, any_truncate: true }] } })))['db.grants']!;
    expect(owner).toMatchObject({ status: 'fail', note: '2개가 db/roles/app-grants.sql과 달라요' });
    expect(owner.fix).toContain('표 주인');
    const empty = byId(await runDoctor(tenantEnv(), deps({ fake: { access_log: [{ ...APP_GRANTS, has_tables: false }] } })))['db.grants']!;
    expect(empty).toMatchObject({ status: 'warn', note: '표가 아직 없어요' });
  });

  it('시계 차이: 2초 안은 통과, 30초 안은 주의, 넘으면 실패예요', async () => {
    const at = async (skewMs: number) => byId(await runDoctor(tenantEnv(), deps({ now: () => Date.now() + skewMs }))).clock!;
    expect((await at(0)).status).toBe('ok');
    expect((await at(10_000)).status).toBe('warn');
    const far = await at(120_000);
    expect(far.status).toBe('fail');
    expect(far.fix).toContain('NTP');
  });
});

describe('[12/14] 설치 전 점검 · 로그인(IdP)', () => {
  it('로그인 앱 비밀 값이 틀리면 실패, 명단 앱에 view-users가 없으면 실패예요', async () => {
    const { http } = fakeHttp({ [`${ADMIN}/users/count`]: () => new Response('', { status: 403 }) });
    const r = byId(await runDoctor(tenantEnv({ DESK_IDP_CLIENT_SECRET: 'x'.repeat(40) }), deps({ http })));
    expect(r['idp.client']!.status).toBe('fail');
    expect(r['idp.directory']).toMatchObject({ status: 'fail', note: '명단 HTTP 403' });
    expect(r['idp.directory']!.fix).toContain('view-users');
  });

  it('Keycloak은 비밀이 틀려도 unauthorized_client라서 설명 글로 갈라요: 틀린 비밀·없는 앱은 실패, 명단 앱 서비스 계정이 꺼졌으면 그렇게 말해요', async () => {
    const wrong = byId(await runDoctor(tenantEnv({ DESK_IDP_CLIENT_SECRET: 'y'.repeat(40), DESK_IDP_DIRECTORY_CLIENT_SECRET: 'z'.repeat(40) }), deps()));
    expect(wrong['idp.client']!.status).toBe('fail');
    expect(wrong['idp.directory']!.fix).toContain('DESK_IDP_DIRECTORY_CLIENT_SECRET');
    const noApp = byId(await runDoctor(tenantEnv({ DESK_IDP_CLIENT_ID: 'no-such-client' }), deps()));
    expect(noApp['idp.client']!.status).toBe('fail');
    // 명단 칸에 로그인 앱(서비스 계정 꺼짐)을 잘못 넣은 경우
    const noSa = byId(await runDoctor(tenantEnv({ DESK_IDP_DIRECTORY_CLIENT_ID: 'one-line-desk-web', DESK_IDP_DIRECTORY_CLIENT_SECRET: SECRETS.web }), deps()));
    expect(noSa['idp.directory']).toMatchObject({ status: 'fail', note: '토큰 HTTP 401', fix: '명단 앱에 서비스 계정을 켜 주세요(Service accounts roles)' });
    // 설명 글을 모르는 IdP는 확인하지 못했다고(주의) 말해요.
    const { http } = fakeHttp({ [TOKEN]: () => json({ error: 'unauthorized_client' }, 400) });
    expect(byId(await runDoctor(tenantEnv(), deps({ http })))['idp.client']!.status).toBe('warn');
  });

  it('로그인 앱에 서비스 계정이 켜져 있으면 주의예요(권한 최소화)', async () => {
    const { http } = fakeHttp({ [TOKEN]: () => json({ access_token: 'x' }) });
    const r = byId(await runDoctor(tenantEnv(), deps({ http })));
    expect(r['idp.client']!.status).toBe('warn');
  });

  it('IdP에 닿지 못하면 로그인 주소만 실패(코드)이고 나머지는 해당 없음이에요', async () => {
    const r = byId(await runDoctor(tenantEnv({ DESK_IDP_ISSUER: 'https://idp.nowhere.test/realms/desk' }), deps()));
    expect(r['idp.discovery']).toMatchObject({ status: 'fail', note: 'ENOTFOUND' });
    for (const id of ['idp.keys', 'idp.client', 'idp.directory', 'idp.mfa']) expect(r[id]!.status).toBe('skip');
  });

  it('IdP가 알려 준 issuer가 설정과 다르면 실패예요', async () => {
    const { http } = fakeHttp({
      [`${ISSUER}/.well-known/openid-configuration`]: () =>
        json({ issuer: `${ISSUER}-other`, authorization_endpoint: 'a', token_endpoint: TOKEN, jwks_uri: `${ISSUER}/protocol/openid-connect/certs` }),
    });
    expect(byId(await runDoctor(tenantEnv(), deps({ http })))['idp.discovery']!.status).toBe('fail');
  });

  it('부서·층 그룹이 없으면 주의예요(수만 말해요)', async () => {
    const { http } = fakeHttp({ [`${ADMIN}/groups?briefRepresentation=true&max=200`]: () => json([{ name: '층', subGroupCount: 2 }]) });
    const r = byId(await runDoctor(tenantEnv(), deps({ http })))['idp.directory']!;
    expect(r).toMatchObject({ status: 'warn', note: '계정 17개 · 부서 그룹 0개 · 층 그룹 2개' });
  });

  it('2단계 인증을 앱이 확인하게 했는데 IdP가 amr·acr을 알리지 않으면 주의, 알리면 통과예요', async () => {
    expect(byId(await runDoctor(tenantEnv({ DESK_REQUIRE_MFA: 'always' }), deps()))['idp.mfa']!.status).toBe('warn');
    const { http } = fakeHttp({
      [`${ISSUER}/.well-known/openid-configuration`]: () =>
        json({
          issuer: ISSUER,
          authorization_endpoint: 'a',
          token_endpoint: TOKEN,
          jwks_uri: `${ISSUER}/protocol/openid-connect/certs`,
          claims_supported: ['amr'],
        }),
    });
    expect(byId(await runDoctor(tenantEnv({ DESK_REQUIRE_MFA: 'always' }), deps({ http })))['idp.mfa']!.status).toBe('ok');
  });

  it('DESK_IDP가 keycloak이 아니면 로그인 항목은 해당 없음이고 IdP에 닿지 않아요', async () => {
    const { http, calls } = fakeHttp();
    const r = byId(await runDoctor(tenantEnv({ DESK_IDP: '' }), deps({ http })));
    expect(r['idp.discovery']!.status).toBe('skip');
    expect(calls.some((c) => c.url.includes('idp.example-corp.test'))).toBe(false);
  });
});

describe('[12/14] 설치 전 점검 · Slack', () => {
  it('토큰이 없으면 해당 없음, 봇 권한이 모자라면 무엇이 없는지만 말해요', async () => {
    expect(byId(await runDoctor(tenantEnv({ SLACK_BOT_TOKEN: '' }), deps())).slack!.status).toBe('skip');
    const { http } = fakeHttp({ 'https://slack.com/api/auth.test': () => json({ ok: true }, 200, { 'x-oauth-scopes': 'users:read.email,chat:write' }) });
    const r = byId(await runDoctor(tenantEnv(), deps({ http }))).slack!;
    expect(r).toMatchObject({ status: 'fail', note: '권한 1개 없음' });
    expect(r.fix).toContain('im:write');
  });
});
