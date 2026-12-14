import { basic, keycloakAdminBase } from '../src/adapters/keycloak';
import type { Db, Queryable } from '../src/core/db';
import { migrationState } from '../src/core/db';
import { checkTenantEnv, GRANT_CHECK_SQL, type GrantCheckRow, grantProblems, PLACEHOLDER } from './tenant-lib';

// 설치 전 점검(12/14, npm run tenant -- doctor). 회사 한 벌을 띄우기 전에 그 회사 환경에 닿아 "돌아가는지"만 확인해요.
// - 읽기만 해요. DB·IdP·Slack에 아무것도 쓰거나 보내지 않아요(Slack은 auth.test, IdP는 토큰 받기와 수 세기만).
// - 값은 찍지 않아요. 주소·비밀 값·직원 이름·부서 이름 대신 됨/안 됨과 수, 고칠 곳 한 줄만 돌려줘요.
// - 오류도 글 대신 코드만(ECONNREFUSED·28P01·HTTP 상태) 남겨요. 오류 글에 주소나 계정 이름이 섞일 수 있어서예요.

export type DoctorStatus = 'ok' | 'warn' | 'fail' | 'skip';
export type DoctorGroup = '설정' | '데이터베이스' | '로그인(IdP)' | '알림';

export interface DoctorItem {
  id: string;
  group: DoctorGroup;
  label: string;
  status: DoctorStatus;
  /** 결과 한 줄(수·판·상태 코드). 값은 넣지 않아요. */
  note?: string;
  /** 고칠 곳 한 줄 */
  fix?: string;
}

export interface DoctorDeps {
  http: typeof fetch;
  /** 앱 계정 주소로 DB를 열어요. 운영 명령은 PostgreSQL만 열어요(빈 주소로 저장소 안 PGlite를 열지 않게). */
  openDb: (url: string) => Promise<Db>;
  now: () => number;
  timeoutMs?: number;
}

/** 시계 차이: 이 안이면 통과, 이걸 넘으면 실패, 사이는 주의예요(밀리초). 보관 지우기·접속기록 1년이 앱 시계와 DB 시계를 둘 다 써요. */
export const CLOCK_OK_MS = 2_000;
export const CLOCK_FAIL_MS = 30_000;
/** 시험·운영 모두 PostgreSQL 17로만 돌려요(docker-compose.yml·CI). */
export const PG_MIN_VERSION = 170000;
const SLACK_SCOPES = ['users:read.email', 'im:write', 'chat:write'];
const SECURE_SSLMODES = ['require', 'verify-ca', 'verify-full'];

const filled = (v: string | undefined): v is string => Boolean(v) && !v!.includes(PLACEHOLDER);

/** 오류를 코드 하나로. 글은 버려요(주소·계정 이름이 섞일 수 있어요). */
export function errorCode(e: unknown): string {
  const err = e as { code?: unknown; name?: unknown; cause?: { code?: unknown } };
  if (typeof err?.cause?.code === 'string') return err.cause.code;
  if (typeof err?.code === 'string') return err.code;
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return '시간 초과';
  return '알 수 없는 오류';
}

async function getJson(
  deps: DoctorDeps,
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; body: Record<string, unknown> | null; headers: Headers }> {
  const res = await deps.http(url, { ...init, signal: AbortSignal.timeout(deps.timeoutMs ?? 5_000) });
  let body: Record<string, unknown> | null = null;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = null;
  }
  return { status: res.status, body, headers: res.headers };
}

/**
 * 토큰 거절 사유 가르기. 표준은 비밀 값이 틀리면 invalid_client인데, Keycloak은 틀려도 unauthorized_client를 주고
 * 설명 글만 달라요(12/14 실제 Keycloak 26에서 확인). 설명 글은 가르는 데만 쓰고 찍지 않아요.
 */
export function tokenRejection(body: Record<string, unknown> | null): 'bad-secret' | 'no-service-account' | 'other' {
  const error = typeof body?.error === 'string' ? body.error : '';
  const desc = typeof body?.error_description === 'string' ? body.error_description : '';
  if (error === 'invalid_client' || /invalid client/i.test(desc)) return 'bad-secret';
  if (error === 'unauthorized_client' && /service.?account/i.test(desc)) return 'no-service-account';
  return 'other';
}

const tokenRequest = (id: string, secret: string): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: basic(id, secret) },
  body: new URLSearchParams({ grant_type: 'client_credentials' }),
});

// ---- 데이터베이스 ----

async function dbChecks(env: Record<string, string>, deps: DoctorDeps): Promise<DoctorItem[]> {
  const G = '데이터베이스' as const;
  const url = env.DATABASE_URL;
  const later = (id: string, label: string): DoctorItem => ({ id, group: G, label, status: 'skip', note: 'DB에 붙지 못해 확인하지 못했어요' });
  const rest = [
    later('db.ssl', '암호화 연결'),
    later('db.version', 'PostgreSQL 판·확장(btree_gist)'),
    later('db.migrations', '마이그레이션'),
    later('db.grants', '앱 계정 권한'),
    later('clock', '서버·DB 시계 차이'),
  ];
  if (!filled(url)) return [{ id: 'db.connect', group: G, label: '연결(앱 계정)', status: 'fail', fix: 'DATABASE_URL(앱 계정)을 채워 주세요' }, ...rest];

  let db: Db | undefined;
  try {
    db = await deps.openDb(url);
    await db.query('select 1');
  } catch (e) {
    await db?.close().catch(() => undefined);
    const code = errorCode(e);
    const fix =
      code === '28P01' || code === '28000'
        ? '앱 계정 이름·비밀번호를 확인해 주세요'
        : code === '3D000'
          ? 'DB 이름을 확인해 주세요(아직 만들지 않았을 수 있어요)'
          : 'DB 주소·방화벽을 확인해 주세요. 사설망이면 이 컴퓨터에서 닿게 열어 둬요(flyctl proxy 등)';
    return [{ id: 'db.connect', group: G, label: '연결(앱 계정)', status: 'fail', note: code, fix }, ...rest];
  }
  try {
    return [
      { id: 'db.connect', group: G, label: '연결(앱 계정)', status: 'ok' },
      await sslCheck(db, url),
      await versionCheck(db),
      await migrationCheck(db),
      await grantCheck(db),
      await clockCheck(db, deps),
    ];
  } finally {
    await db.close().catch(() => undefined);
  }
}

async function sslCheck(db: Queryable, url: string): Promise<DoctorItem> {
  const base = { id: 'db.ssl', group: '데이터베이스' as const, label: '암호화 연결' };
  let sslmode = '';
  let host = '';
  try {
    const u = new URL(url);
    sslmode = u.searchParams.get('sslmode') ?? '';
    host = u.hostname;
  } catch {
    /* 주소 모양은 설정 검사가 말해요 */
  }
  let encrypted: boolean | null = null;
  try {
    encrypted = (await db.query<{ ssl: boolean | null }>('select ssl from pg_stat_ssl where pid = pg_backend_pid()')).rows[0]?.ssl ?? null;
  } catch {
    encrypted = null;
  }
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
  if (encrypted === false) {
    if (local)
      return {
        ...base,
        status: 'warn',
        note: '암호화하지 않았어요 · 이 컴퓨터 안 주소',
        fix: '터널(flyctl proxy 등)로 붙은 거라면, 앱이 실제로 쓰는 주소에서 다시 확인해 주세요',
      };
    return { ...base, status: 'fail', note: '암호화하지 않았어요', fix: 'DB에서 SSL을 켜고 DATABASE_URL에 sslmode=verify-full(적어도 require)을 붙여 주세요' };
  }
  if (encrypted === null) {
    if (SECURE_SSLMODES.includes(sslmode)) return { ...base, status: 'ok', note: `sslmode=${sslmode} · DB에서 직접 확인하지는 못했어요` };
    return { ...base, status: 'warn', note: '암호화 여부를 확인하지 못했어요', fix: 'DATABASE_URL에 sslmode=verify-full(적어도 require)을 붙여 주세요' };
  }
  if (!SECURE_SSLMODES.includes(sslmode))
    return {
      ...base,
      status: 'warn',
      note: '지금은 암호화됐어요',
      fix: 'DATABASE_URL에 sslmode=verify-full(적어도 require)이 없어 암호화 없이 붙을 수도 있어요. 붙여 주세요',
    };
  return { ...base, status: 'ok', note: sslmode === 'verify-full' ? '암호화·인증서·주소 확인' : `암호화 · sslmode=${sslmode}` };
}

async function versionCheck(db: Queryable): Promise<DoctorItem> {
  const base = { id: 'db.version', group: '데이터베이스' as const, label: 'PostgreSQL 판·확장(btree_gist)' };
  const { rows } = await db.query<{ v: number; installed: boolean; available: boolean }>(
    `select current_setting('server_version_num')::int as v,
      exists (select 1 from pg_extension where extname = 'btree_gist') as installed,
      exists (select 1 from pg_available_extensions where name = 'btree_gist') as available`,
  );
  const r = rows[0]!;
  const major = Math.floor(Number(r.v) / 10000);
  if (!r.installed && !r.available)
    return {
      ...base,
      status: 'fail',
      note: `PostgreSQL ${major}`,
      fix: 'btree_gist 확장을 쓸 수 없어요. 회의실 겹침 막기에 꼭 필요해요. 관리형 DB 설정에서 확장을 허용해 주세요',
    };
  const ext = r.installed ? 'btree_gist 설치됨' : 'btree_gist 쓸 수 있음 · 마이그레이션이 설치해요';
  if (Number(r.v) < PG_MIN_VERSION)
    return { ...base, status: 'warn', note: `PostgreSQL ${major} · ${ext}`, fix: '시험은 PostgreSQL 17로만 해요. 17 이상을 권해요' };
  return { ...base, status: 'ok', note: `PostgreSQL ${major} · ${ext}` };
}

async function migrationCheck(db: Queryable): Promise<DoctorItem> {
  const base = { id: 'db.migrations', group: '데이터베이스' as const, label: '마이그레이션' };
  try {
    const { pending, newer } = await migrationState(db);
    if (newer.length)
      return { ...base, status: 'warn', note: `이 판보다 새 기록 ${newer.length}개`, fix: '앞 판으로 되돌린 DB예요. 장애런북 3절을 확인해 주세요' };
    if (pending.length)
      return {
        ...base,
        status: 'warn',
        note: `아직 안 돌린 것 ${pending.length}개`,
        fix: '첫 배포 전이면 npm run tenant -- db-init --id <회사 ID>를 돌려 주세요',
      };
    return { ...base, status: 'ok', note: '모두 적용됨' };
  } catch {
    return { ...base, status: 'fail', note: '기록이 이 판의 마이그레이션 폴더와 맞지 않아요', fix: '다른 앱의 DB이거나 기록을 손으로 고쳤는지 확인해 주세요' };
  }
}

async function grantCheck(db: Queryable): Promise<DoctorItem> {
  const base = { id: 'db.grants', group: '데이터베이스' as const, label: '앱 계정 권한' };
  const row = (await db.query<GrantCheckRow>(GRANT_CHECK_SQL)).rows[0]!;
  const problems = grantProblems(row);
  if (!row.has_tables) return { ...base, status: 'warn', note: '표가 아직 없어요', fix: 'db-init(마이그레이션 → 권한)을 먼저 돌려 주세요' };
  if (problems.length) return { ...base, status: 'fail', note: `${problems.length}개가 db/roles/app-grants.sql과 달라요`, fix: problems.join(' / ') };
  return { ...base, status: 'ok', note: '꼭 필요한 권한만 있어요' };
}

async function clockCheck(db: Queryable, deps: DoctorDeps): Promise<DoctorItem> {
  const base = { id: 'clock', group: '데이터베이스' as const, label: '서버·DB 시계 차이' };
  const before = deps.now();
  const dbMs = Number((await db.query<{ ms: string | number }>('select (extract(epoch from clock_timestamp()) * 1000)::bigint as ms')).rows[0]!.ms);
  const after = deps.now();
  const skew = Math.abs(dbMs - (before + after) / 2);
  const note = `${(skew / 1000).toFixed(1)}초`;
  const fix = '서버와 DB 시계를 시간 서버(NTP)로 맞춰 주세요. 보관 기간 지우기·접속기록 1년이 두 시계를 같이 써요';
  if (skew > CLOCK_FAIL_MS) return { ...base, status: 'fail', note, fix };
  if (skew > CLOCK_OK_MS) return { ...base, status: 'warn', note, fix };
  return { ...base, status: 'ok', note };
}

// ---- 로그인(IdP) ----

async function idpChecks(env: Record<string, string>, deps: DoctorDeps): Promise<DoctorItem[]> {
  const G = '로그인(IdP)' as const;
  const skipped = (note: string): DoctorItem[] =>
    (
      [
        ['idp.discovery', '로그인 주소(OIDC)'],
        ['idp.keys', '로그인 서명 키'],
        ['idp.client', '로그인 앱 비밀 값'],
        ['idp.directory', '직원 명단 읽기'],
        ['idp.mfa', '2단계 인증 근거'],
      ] as const
    ).map(([id, label]) => ({ id, group: G, label, status: 'skip' as const, note }));
  if (env.DESK_IDP !== 'keycloak') return skipped('DESK_IDP=keycloak이 아니에요');
  const issuer = env.DESK_IDP_ISSUER;
  if (!filled(issuer)) return skipped('DESK_IDP_ISSUER를 채운 뒤 확인해요');

  // 1) 디스커버리
  let meta: Record<string, unknown>;
  try {
    const res = await getJson(deps, `${issuer}/.well-known/openid-configuration`);
    if (res.status !== 200 || !res.body) {
      const [first, ...others] = skipped('로그인 주소를 읽지 못해 확인하지 못했어요');
      return [{ ...first!, status: 'fail', note: `HTTP ${res.status}`, fix: 'DESK_IDP_ISSUER가 맞는지(realm 이름 포함) 확인해 주세요' }, ...others];
    }
    meta = res.body;
  } catch (e) {
    const [first, ...others] = skipped('로그인 주소에 닿지 못해 확인하지 못했어요');
    return [{ ...first!, status: 'fail', note: errorCode(e), fix: 'IdP 주소·방화벽·사내 프록시(NODE_USE_ENV_PROXY)를 확인해 주세요' }, ...others];
  }
  const out: DoctorItem[] = [];
  const endpoints = ['authorization_endpoint', 'token_endpoint', 'jwks_uri'].filter((k) => typeof meta[k] !== 'string');
  if (String(meta.issuer).replace(/\/$/, '') !== issuer.replace(/\/$/, ''))
    out.push({
      id: 'idp.discovery',
      group: G,
      label: '로그인 주소(OIDC)',
      status: 'fail',
      note: 'IdP가 알려 준 issuer가 설정과 달라요',
      fix: 'DESK_IDP_ISSUER를 IdP의 issuer 값과 똑같이(끝 / 포함 여부까지) 맞춰 주세요',
    });
  else if (endpoints.length)
    out.push({
      id: 'idp.discovery',
      group: G,
      label: '로그인 주소(OIDC)',
      status: 'fail',
      note: `${endpoints.join('·')}가 없어요`,
      fix: 'OIDC를 지원하는 IdP 주소인지 확인해 주세요',
    });
  else out.push({ id: 'idp.discovery', group: G, label: '로그인 주소(OIDC)', status: 'ok' });
  const tokenEndpoint = typeof meta.token_endpoint === 'string' ? meta.token_endpoint : '';

  // 2) 서명 키
  try {
    if (typeof meta.jwks_uri !== 'string') throw Object.assign(new Error(), { code: 'jwks_uri 없음' });
    const res = await getJson(deps, meta.jwks_uri);
    const keys = Array.isArray(res.body?.keys) ? (res.body!.keys as { use?: string; kty?: string }[]) : [];
    const sig = keys.filter((k) => k.use !== 'enc' && (k.kty === 'RSA' || k.kty === 'EC'));
    out.push(
      sig.length
        ? { id: 'idp.keys', group: G, label: '로그인 서명 키', status: 'ok', note: `서명 키 ${sig.length}개` }
        : {
            id: 'idp.keys',
            group: G,
            label: '로그인 서명 키',
            status: 'fail',
            note: `HTTP ${res.status} · 서명 키 0개`,
            fix: 'IdP에 RSA·EC 서명 키가 있는지 확인해 주세요',
          },
    );
  } catch (e) {
    out.push({ id: 'idp.keys', group: G, label: '로그인 서명 키', status: 'fail', note: errorCode(e), fix: 'jwks_uri에 이 서버가 닿는지 확인해 주세요' });
  }

  // 3) 로그인 앱 비밀 값. client_credentials를 물어 보고, 거절 사유로 비밀 값이 맞는지만 봐요(로그인 앱은 서비스 계정이 꺼져 있는 게 맞아요).
  out.push(await clientSecretCheck(env, deps, tokenEndpoint));
  // 4) 직원 명단
  out.push(await directoryCheck(env, deps, tokenEndpoint, issuer));
  // 5) 2단계 인증
  out.push(mfaCheck(env, meta));
  return out;
}

async function clientSecretCheck(env: Record<string, string>, deps: DoctorDeps, tokenEndpoint: string): Promise<DoctorItem> {
  const base = { id: 'idp.client', group: '로그인(IdP)' as const, label: '로그인 앱 비밀 값' };
  const id = env.DESK_IDP_CLIENT_ID ?? 'one-line-desk-web';
  if (!filled(env.DESK_IDP_CLIENT_SECRET)) return { ...base, status: 'fail', fix: 'DESK_IDP_CLIENT_SECRET을 채워 주세요' };
  if (!tokenEndpoint) return { ...base, status: 'skip', note: '토큰 주소가 없어 확인하지 못했어요' };
  try {
    const res = await getJson(deps, tokenEndpoint, tokenRequest(id, env.DESK_IDP_CLIENT_SECRET));
    if (res.status === 200)
      return { ...base, status: 'warn', note: '비밀 값은 맞아요', fix: '로그인 앱에 서비스 계정이 켜져 있어요. 필요 없으니 꺼 주세요(권한 최소화)' };
    const why = tokenRejection(res.body);
    if (why === 'no-service-account') return { ...base, status: 'ok', note: '비밀 값이 맞아요' };
    if (why === 'bad-secret')
      return { ...base, status: 'fail', note: `HTTP ${res.status}`, fix: 'DESK_IDP_CLIENT_ID·DESK_IDP_CLIENT_SECRET이 IdP의 로그인 앱과 맞는지 확인해 주세요' };
    return { ...base, status: 'warn', note: `HTTP ${res.status}`, fix: '이 IdP에서는 비밀 값을 미리 확인하지 못했어요. 로그인 한 번으로 확인해 주세요' };
  } catch (e) {
    return { ...base, status: 'fail', note: errorCode(e), fix: '토큰 주소에 이 서버가 닿는지 확인해 주세요' };
  }
}

async function directoryCheck(env: Record<string, string>, deps: DoctorDeps, tokenEndpoint: string, issuer: string): Promise<DoctorItem> {
  const base = { id: 'idp.directory', group: '로그인(IdP)' as const, label: '직원 명단 읽기' };
  const id = env.DESK_IDP_DIRECTORY_CLIENT_ID ?? 'one-line-desk-directory';
  if (!filled(env.DESK_IDP_DIRECTORY_CLIENT_SECRET)) return { ...base, status: 'fail', fix: 'DESK_IDP_DIRECTORY_CLIENT_SECRET을 채워 주세요' };
  if (!tokenEndpoint) return { ...base, status: 'skip', note: '토큰 주소가 없어 확인하지 못했어요' };
  try {
    const tok = await getJson(deps, tokenEndpoint, tokenRequest(id, env.DESK_IDP_DIRECTORY_CLIENT_SECRET));
    if (tok.status !== 200 || typeof tok.body?.access_token !== 'string') {
      const fix =
        tokenRejection(tok.body) === 'no-service-account'
          ? '명단 앱에 서비스 계정을 켜 주세요(Service accounts roles)'
          : 'DESK_IDP_DIRECTORY_CLIENT_ID·DESK_IDP_DIRECTORY_CLIENT_SECRET이 IdP의 명단 앱과 맞는지 확인해 주세요';
      return { ...base, status: 'fail', note: `토큰 HTTP ${tok.status}`, fix };
    }
    const auth = { headers: { authorization: `Bearer ${tok.body.access_token}` } };
    const admin = keycloakAdminBase(issuer);
    const count = await deps.http(`${admin}/users/count`, { ...auth, signal: AbortSignal.timeout(deps.timeoutMs ?? 5_000) });
    if (count.status === 403)
      return { ...base, status: 'fail', note: '명단 HTTP 403', fix: '명단 앱 서비스 계정에 realm-management의 view-users 역할을 주세요' };
    if (!count.ok) return { ...base, status: 'fail', note: `명단 HTTP ${count.status}`, fix: 'Keycloak 관리 API(/admin/realms/…)에 닿는지 확인해 주세요' };
    const people = Number(await count.text());
    // 부서·층·역할은 /부서/…·/층/…·/역할/… 그룹 경로로 읽어요(profileFromGroups). 이름은 빼고 수만 봐요.
    const groups = await getJson(deps, `${admin}/groups?briefRepresentation=true&max=200`, auth);
    const list = Array.isArray(groups.body) ? (groups.body as unknown as { name?: string; subGroupCount?: number; subGroups?: unknown[] }[]) : [];
    const sub = (name: string) => {
      const g = list.find((x) => x.name === name);
      return g ? (g.subGroupCount ?? g.subGroups?.length ?? 0) : null;
    };
    const dept = sub('부서');
    const floor = sub('층');
    const note = `계정 ${Number.isFinite(people) ? people : '?'}개 · 부서 그룹 ${dept ?? 0}개 · 층 그룹 ${floor ?? 0}개`;
    if (!dept) return { ...base, status: 'warn', note, fix: '/부서/<부서 이름> 그룹이 없어요. 없으면 부서가 비어 보이고 담당·공지 대상이 틀려요' };
    if (!floor) return { ...base, status: 'warn', note, fix: '/층/<층> 그룹이 없어요. 없으면 회의실·탕비실 층이 비어 보여요' };
    return { ...base, status: 'ok', note };
  } catch (e) {
    return { ...base, status: 'fail', note: errorCode(e), fix: 'IdP 관리 API에 이 서버가 닿는지 확인해 주세요' };
  }
}

function mfaCheck(env: Record<string, string>, meta: Record<string, unknown>): DoctorItem {
  const base = { id: 'idp.mfa', group: '로그인(IdP)' as const, label: '2단계 인증 근거' };
  if ((env.DESK_REQUIRE_MFA ?? 'off') !== 'always') return { ...base, status: 'skip', note: 'IdP 조건부 접근에 맡겨요 · DESK_REQUIRE_MFA=off' };
  const claims = Array.isArray(meta.claims_supported) ? (meta.claims_supported as string[]) : [];
  const acrs = Array.isArray(meta.acr_values_supported) ? (meta.acr_values_supported as string[]) : [];
  const wanted = (env.DESK_IDP_MFA_ACR ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (claims.includes('amr') || wanted.some((a) => acrs.includes(a))) return { ...base, status: 'ok', note: 'IdP가 amr·acr을 알려 줘요' };
  return {
    ...base,
    status: 'warn',
    note: 'IdP 안내에 amr·acr이 없어요',
    fix: '2단계 인증으로 한 번 로그인해서 들어가지는지 확인해 주세요. 안 되면 DESK_IDP_MFA_AMR·DESK_IDP_MFA_ACR을 IdP 값에 맞춰요',
  };
}

// ---- 알림 ----

async function slackCheck(env: Record<string, string>, deps: DoctorDeps): Promise<DoctorItem> {
  const base = { id: 'slack', group: '알림' as const, label: 'Slack 알림' };
  if (!filled(env.SLACK_BOT_TOKEN)) return { ...base, status: 'skip', note: '꺼져 있어요 · 앱 안 알림만' };
  try {
    // auth.test는 아무것도 보내지 않고 토큰과 권한만 알려 줘요.
    const res = await getJson(deps, 'https://slack.com/api/auth.test', { method: 'POST', headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}` } });
    if (res.body?.ok !== true)
      return {
        ...base,
        status: 'fail',
        note: typeof res.body?.error === 'string' ? res.body.error : `HTTP ${res.status}`,
        fix: 'SLACK_BOT_TOKEN이 맞는지, 앱이 워크스페이스에 설치됐는지 확인해 주세요',
      };
    const scopes = (res.headers.get('x-oauth-scopes') ?? '').split(',').map((s) => s.trim());
    const missing = SLACK_SCOPES.filter((s) => !scopes.includes(s));
    if (missing.length)
      return { ...base, status: 'fail', note: `권한 ${missing.length}개 없음`, fix: `봇 권한 ${missing.join('·')}을 더하고 앱을 다시 설치해 주세요` };
    return { ...base, status: 'ok', note: `봇 권한 ${SLACK_SCOPES.length}개 확인` };
  } catch (e) {
    return { ...base, status: 'fail', note: errorCode(e), fix: 'slack.com에 이 서버가 닿는지(사내 프록시) 확인해 주세요' };
  }
}

// ---- 모으기 ----

/** 회사 한 벌 설정(tenant.env)으로 설치 전 점검을 돌려요. 하나가 실패해도 나머지를 다 봐요. */
export async function runDoctor(env: Record<string, string>, deps: DoctorDeps): Promise<DoctorItem[]> {
  const problems = checkTenantEnv(env);
  const config: DoctorItem = problems.length
    ? { id: 'config', group: '설정', label: '설정 파일(tenant.env)', status: 'fail', note: `${problems.length}개 고칠 곳`, fix: problems.join(' / ') }
    : { id: 'config', group: '설정', label: '설정 파일(tenant.env)', status: 'ok' };
  const [db, idp, slack] = await Promise.all([dbChecks(env, deps), idpChecks(env, deps), slackCheck(env, deps)]);
  return [config, ...db, ...idp, slack];
}

export function summarize(items: DoctorItem[]): Record<DoctorStatus, number> {
  const out: Record<DoctorStatus, number> = { ok: 0, warn: 0, fail: 0, skip: 0 };
  for (const i of items) out[i.status] += 1;
  return out;
}

const MARK: Record<DoctorStatus, string> = { ok: '✓ 통과', warn: '! 주의', fail: '✗ 실패', skip: '- 해당 없음' };
const GROUPS: DoctorGroup[] = ['설정', '데이터베이스', '로그인(IdP)', '알림'];

const summaryLine = (items: DoctorItem[]) => {
  const s = summarize(items);
  return `${items.length}개 중 통과 ${s.ok} · 주의 ${s.warn} · 실패 ${s.fail} · 해당 없음 ${s.skip}`;
};

/** 터미널에 찍을 글. 값은 없고 항목 이름·결과·고칠 곳만 있어요. */
export function formatDoctor(tenantId: string, items: DoctorItem[], when: string): string {
  const lines = [`한 줄 데스크 설치 전 점검 · 회사 ${tenantId} · ${when}`, ''];
  for (const g of GROUPS) {
    const inGroup = items.filter((i) => i.group === g);
    if (!inGroup.length) continue;
    lines.push(g);
    for (const i of inGroup) {
      lines.push(`  ${MARK[i.status]}  ${i.label}${i.note ? ` (${i.note})` : ''}`);
      if (i.fix && i.status !== 'ok') for (const f of i.fix.split(' / ')) lines.push(`      → ${f}`);
    }
  }
  lines.push('', summaryLine(items));
  return lines.join('\n');
}

/** 고객 IT 담당에게 건넬 한 장(마크다운). 회사 비공개 폴더에만 써요. */
export function doctorMarkdown(tenantId: string, items: DoctorItem[], when: string): string {
  const cell = (s: string | undefined) => (s ?? '').replaceAll('|', '\\|');
  const lines = [
    `# 한 줄 데스크 설치 전 점검`,
    '',
    `- 회사: ${tenantId}`,
    `- 점검 시각: ${when}`,
    `- 결과: ${summaryLine(items)}`,
    '- 이 점검은 읽기만 했어요. DB·로그인·Slack에 아무것도 쓰거나 보내지 않았고, 주소·비밀 값·직원 이름은 적지 않았어요.',
    '',
    '| 구분 | 항목 | 결과 | 내용 | 고칠 곳 |',
    '|---|---|---|---|---|',
    ...items.map((i) => `| ${i.group} | ${cell(i.label)} | ${MARK[i.status]} | ${cell(i.note)} | ${i.status === 'ok' ? '' : cell(i.fix)} |`),
    '',
  ];
  return lines.join('\n');
}
