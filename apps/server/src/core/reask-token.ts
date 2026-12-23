import { randomUUID } from 'node:crypto';
import type { Slots } from '@one-line-desk/shared';
import { openJson, sealJson, sealKey } from './seal';

// 되묻기 토큰(ADR-30 초안, 12/21 임시). 되물을 때 이미 알아들은 칸 값을 서버가 봉인해 브라우저에 맡겨요.
// - 안에는 가명 ID·동작·검증된 칸 값·물은 칸·고를 수 있던 버튼 글자만 넣어요. 원문과 사람이 쓴 낱말은 넣지 않아요(R13).
//   버튼 글자는 서버가 정한 고정 값("오후 7시", "내일", "6명")이에요.
// - 5분 뒤 만료되고 한 번만 써요. 한 번 쓴 표는 서버 메모리에만 있어요(DB 0). 다시 켜면 비지만, 실행은 영수증(같은 요청 ID 한 번)이 또 막아요.
// - 브라우저는 화면 메모리에만 두고 POST 본문으로만 보내요(URL·브라우저 저장소 0).

export const REASK_TTL_MS = 5 * 60 * 1000;
/** 한 요청에 되묻기는 두 번까지예요. 세 번째로 물어야 하면 조건 칩 카드로 넘겨요. */
export const REASK_MAX = 2;

// slot(12/21): 날짜·시각을 한 번에 — 실제로 비어 있는 때를 버튼으로 줘요.
export const REASK_FIELDS = ['date', 'start', 'ampm', 'size', 'kind', 'when', 'slot'] as const;
export type ReaskField = (typeof REASK_FIELDS)[number];

export interface ReaskCarry {
  /** 동작: 예약 또는 대여 */
  action: 'reserve' | 'rent';
  /** 처음 문장이 시키는 말이었는지 */
  command: boolean;
  slots: Slots;
  roomId?: string;
  kinds?: string[];
  /** 지금까지 물은 횟수 */
  asked: number;
  /** 이번에 물은 칸 */
  field: ReaskField;
  /** 이번에 보여 준 버튼 글자(서버 고정 값) */
  choices: string[];
}

interface Payload extends ReaskCarry {
  jti: string;
  u: string;
  exp: number;
}

export type ReaskOpen = { ok: true; carry: ReaskCarry } | { ok: false; reason: 'bad' | 'owner' | 'expired' | 'used' };

const AAD = 'reask-token';

export class ReaskTokens {
  private readonly key: Buffer;
  /** 한 번 쓴 토큰 ID와 만료 시각. 서버 메모리에만 둬요. */
  private readonly used = new Map<string, number>();

  constructor(
    secret: string,
    private readonly now: () => number,
  ) {
    this.key = sealKey(secret, 'reask');
  }

  seal(pseudonymId: string, carry: ReaskCarry): string {
    const payload: Payload = { ...carry, jti: randomUUID(), u: pseudonymId, exp: this.now() + REASK_TTL_MS };
    return sealJson(this.key, AAD, payload);
  }

  /** 열고 바로 쓴 것으로 표시해요(한 번만). */
  open(token: string, pseudonymId: string): ReaskOpen {
    if (!/^[A-Za-z0-9_-]{1,4096}$/.test(token)) return { ok: false, reason: 'bad' };
    const raw = openJson(this.key, AAD, token);
    if (!raw || typeof raw.jti !== 'string' || typeof raw.u !== 'string' || typeof raw.exp !== 'number') return { ok: false, reason: 'bad' };
    const p = raw as unknown as Payload;
    if (p.u !== pseudonymId) return { ok: false, reason: 'owner' };
    const now = this.now();
    if (p.exp <= now) return { ok: false, reason: 'expired' };
    for (const [id, exp] of this.used) if (exp <= now) this.used.delete(id);
    if (this.used.has(p.jti)) return { ok: false, reason: 'used' };
    this.used.set(p.jti, p.exp);
    const { jti: _j, u: _u, exp: _e, ...carry } = p;
    return { ok: true, carry };
  }
}

// ── 대화 맥락 토큰(ADR-31 초안, 12/21 임시) ─────────────────────────────
// 답마다 "방금 찾거나 잡은 조건"을 봉인해 브라우저 화면 메모리에 맡겨요. 다음 문장이 "4시로", "그거 말고", "아까 그 방"처럼
// 앞 대화를 가리키면 그 조건에 이어 붙여 다시 찾아요. 이어 붙인 문장은 바로 실행하지 않아요(ADR-19 "고쳐 말하기"는 카드로만).
// 되묻기 토큰과 달리 여러 번 써도 돼요(읽기만 하는 값이라서). 10분 뒤 만료돼요. 원문·사람이 쓴 낱말은 넣지 않아요.

export const CONTEXT_TTL_MS = 10 * 60 * 1000;

export interface ChatContextState {
  action: 'reserve' | 'rent';
  slots: Slots;
  roomId?: string;
  kinds?: string[];
  /** 앞 답에서 실제로 예약·대여했는지 */
  booked?: boolean;
}

interface ContextPayload extends ChatContextState {
  u: string;
  exp: number;
}

const CONTEXT_AAD = 'chat-context';

export class ChatContextTokens {
  private readonly key: Buffer;

  constructor(
    secret: string,
    private readonly now: () => number,
  ) {
    this.key = sealKey(secret, 'chat-context');
  }

  seal(pseudonymId: string, state: ChatContextState): string {
    const payload: ContextPayload = { ...state, u: pseudonymId, exp: this.now() + CONTEXT_TTL_MS };
    return sealJson(this.key, CONTEXT_AAD, payload);
  }

  /** 남의 것·고친 것·만료된 것은 null이에요. 그때는 앞 대화 없이 새 문장으로 다뤄요. */
  open(token: string, pseudonymId: string): ChatContextState | null {
    if (!/^[A-Za-z0-9_-]{1,4096}$/.test(token)) return null;
    const raw = openJson(this.key, CONTEXT_AAD, token);
    if (!raw || raw.u !== pseudonymId || typeof raw.exp !== 'number' || raw.exp <= this.now()) return null;
    const { u: _u, exp: _e, ...state } = raw as unknown as ContextPayload;
    return state;
  }
}
