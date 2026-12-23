import { EQUIPMENT, kstDate, kstToEpoch, LOAN_KINDS, type RoomQuery } from '@one-line-desk/shared';
import { z } from 'zod';
import type { BusyRow, RoomRow } from './repo';

// 빈 회의실 후보·대안 계산(ADR-06, R5). DB에서 읽은 회의실·차 있는 구간만 받아 계산해요. 예약자는 모르고 몰라도 돼요.

export const MINUTE = 60_000;
const KST_MS = 9 * 60 * MINUTE;
/** 대안은 30분 단위로 앞뒤 4시간 안, 07:00~22:00 사이에서만 찾아요. */
const STEP_MINUTES = 30;
const MAX_SHIFT_STEPS = 8;
export const DAY_OPEN = '07:00';
export const DAY_CLOSE = '22:00';
export const MAX_CANDIDATES = 3;
export const MAX_ALTERNATIVES = 2;
/** 매주 반복 예약 횟수 상한(11/5). 확인 시트 한 번으로 잡는 수라 두 달(8주)까지예요. */
export const REPEAT_MAX_WEEKS = 8;
export const WEEK = 7 * 24 * 60 * MINUTE;

/** 들어오는 조건은 남의 입력으로 보고 길이·정해진 목록으로 검증해요(ADR-14). */
export const RoomQuerySchema = z.strictObject({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  minutes: z.number().int().min(10).max(600),
  people: z.number().int().min(1).max(200),
  equipment: z.array(z.enum(EQUIPMENT)).max(EQUIPMENT.length),
  floor: z
    .string()
    .regex(/^\d{1,2}층$/)
    .optional(),
});

export const KST_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+09:00$/;

/** 'rooms:reserve' plan 매개변수. 하루 안의 한 구간만(반복·여러 날 없음, F2-8). 자유 문장 칸은 없어요. */
export const ReserveParamsSchema = z
  .strictObject({
    roomId: z.string().regex(/^[a-z0-9-]{1,40}$/),
    start: z.string().regex(KST_ISO),
    end: z.string().regex(KST_ISO),
    query: RoomQuerySchema,
    /** 여러 팀 회의(11/4, ADR-28): 예약하면 팀마다 참석자 고르기 요청을 보내요. 부서 이름과 짐작한 인원뿐이에요. */
    joint: z
      .array(z.strictObject({ department: z.string().min(1).max(40), estimate: z.number().int().min(0).max(200) }))
      .min(1)
      .max(6)
      .optional(),
    /** 매주 같은 시간 반복(11/5, ADR-19 보강): 첫 주를 포함한 횟수. 채팅 자동 실행에는 쓰지 않고 확인 시트로만 잡아요. */
    repeatWeeks: z.number().int().min(2).max(REPEAT_MAX_WEEKS).optional(),
    /** 여러 단계 plan(ADR-32 초안, 12/21 임시): 회의실을 잡으면서 같은 시간 동안 같이 빌릴 장비 종류. 확인 시트 한 번으로 같이 실행해요. */
    loanKinds: z.array(z.enum(LOAN_KINDS)).min(1).max(3).optional(),
  })
  .refine(
    (p) => {
      const start = Date.parse(p.start);
      const end = Date.parse(p.end);
      return end > start && end - start <= 600 * MINUTE && kstDate(start) === p.query.date && kstDate(end - 1) === p.query.date;
    },
    { message: '하루 안의 한 구간만 예약해요' },
  );
export type ReserveParams = z.infer<typeof ReserveParamsSchema>;

/** 'YYYY-MM-DDTHH:MM:SS+09:00' */
export function kstIso(at: number): string {
  return `${new Date(at + KST_MS).toISOString().slice(0, 19)}+09:00`;
}

export function dayBounds(date: string): { from: number; to: number } {
  const from = kstToEpoch(date, '00:00');
  return { from, to: from + 24 * 60 * MINUTE };
}

export type QueryCheck =
  | { ok: true; query: RoomQuery; start: number; end: number }
  | {
      ok: false;
      query: Partial<RoomQuery>;
      missing: string[];
      problem?: string;
      /** 지난 시간이면 'past', 그 밖의 고칠 값은 'bad-time' */ code?: 'past' | 'bad-time';
    };

/** 빠진 값(날짜·시작 시각·인원)과 고칠 값(지난 시간, 하루를 넘는 길이)을 찾아요(F2-1). */
export function checkQuery(partial: Partial<RoomQuery>, now: number): QueryCheck {
  const missing: string[] = [];
  if (!partial.date) missing.push('날짜');
  if (!partial.start) missing.push('시작 시각');
  if (!partial.people) missing.push('인원');
  if (!partial.minutes) missing.push('길이');
  if (missing.length) return { ok: false, query: partial, missing };

  const parsed = RoomQuerySchema.safeParse({ equipment: [], ...partial });
  if (!parsed.success) return { ok: false, query: partial, missing: [], problem: '조건을 알아보지 못했어요. 칩을 고쳐 주세요', code: 'bad-time' };
  const query = parsed.data;
  const start = kstToEpoch(query.date, query.start);
  if (Number.isNaN(start) || kstDate(start) !== query.date)
    return { ok: false, query, missing: [], problem: '없는 날짜예요. 날짜를 고쳐 주세요', code: 'bad-time' };
  const end = start + query.minutes * MINUTE;
  if (kstDate(end - 1) !== query.date)
    return { ok: false, query, missing: [], problem: '하루 안의 시간만 예약할 수 있어요. 길이를 줄여 주세요', code: 'bad-time' };
  if (start < now) return { ok: false, query, missing: [], problem: '이미 지난 시간이에요. 날짜나 시작 시각을 고쳐 주세요', code: 'past' };
  return { ok: true, query, start, end };
}

/** 후보·대안 한 칸. 회의실 정보와 구간·맞은 조건뿐이에요. */
export interface Slot {
  room: RoomRow;
  start: number;
  end: number;
  matched: string[];
  /** 대안일 때: 같은 회의실 30분 뒤 · 같은 층 다른 회의실 · 다른 층 */
  reason?: string;
}

function fitsPeopleAndEquipment(room: RoomRow, q: RoomQuery): boolean {
  return room.capacity >= q.people && q.equipment.every((e) => room.equipment.includes(e));
}

function matches(room: RoomRow, q: RoomQuery): boolean {
  return fitsPeopleAndEquipment(room, q) && (!q.floor || room.floor === q.floor);
}

/** 내 층(home)과 몇 층 떨어졌는지. 내 층을 모르면(MCP) 0이에요. */
function floorDistance(room: RoomRow, home?: string): number {
  const a = parseInt(room.floor, 10);
  const b = home ? parseInt(home, 10) : NaN;
  return Number.isNaN(a) || Number.isNaN(b) ? 0 : Math.abs(a - b);
}

/**
 * 추천 순서(10/28 사용성 점검): 내 층에서 가까운 회의실부터, 같으면 인원에 가장 꼭 맞는 회의실, 같으면 낮은 층, 같으면 ID 순이에요.
 * 내 층을 모르면(MCP) 인원 순이에요.
 */
function rankFor(home?: string): (a: RoomRow, b: RoomRow) => number {
  return (a, b) =>
    floorDistance(a, home) - floorDistance(b, home) || a.capacity - b.capacity || parseInt(a.floor, 10) - parseInt(b.floor, 10) || a.id.localeCompare(b.id);
}

/** 내 층 회의실이면 맞은 조건에 "내 층"을 붙여서 왜 먼저 나왔는지 보여 줘요. */
function markHome(slot: Slot, home?: string): Slot {
  return home && slot.room.floor === home && !slot.matched.includes(home) ? { ...slot, matched: [...slot.matched, '내 층'] } : slot;
}

export function isFree(busy: BusyRow[], roomId: string, start: number, end: number): boolean {
  return !busy.some((b) => b.roomId === roomId && b.start < end && start < b.end);
}

function matchedConditions(room: RoomRow, q: RoomQuery): string[] {
  const matched = [`인원 ${q.people}명`, ...q.equipment];
  if (q.floor && room.floor === q.floor) matched.push(q.floor);
  return matched;
}

export function makeSlot(room: RoomRow, start: number, end: number, q: RoomQuery, reason?: string): Slot {
  return { room, start, end, matched: matchedConditions(room, q), ...(reason ? { reason } : {}) };
}

/** 후보 최대 3개. 없으면 가까운 대안 최대 2개(R5). */
/** home은 찾는 사람의 층이에요. 그 층에서 가까운 회의실부터 보여 줘요. */
export function searchSlots(input: { rooms: RoomRow[]; busy: BusyRow[]; query: RoomQuery; start: number; end: number; now: number; home?: string }): {
  candidates: Slot[];
  alternatives: Slot[];
} {
  const { rooms, busy, query, start, end, now, home } = input;
  const matching = rooms.filter((r) => matches(r, query)).sort(rankFor(home));
  const candidates = matching
    .filter((r) => isFree(busy, r.id, start, end))
    .slice(0, MAX_CANDIDATES)
    .map((r) => markHome(makeSlot(r, start, end, query), home));
  if (candidates.length) return { candidates, alternatives: [] };
  return {
    candidates,
    alternatives: alternativeSlots({ rooms, busy, query, start, end, now, anchors: matching, floor: query.floor ?? home ?? matching[0]?.floor, home }),
  };
}

/**
 * 대안 규칙(ADR-06): 같은 회의실 앞뒤 가까운 시간 → 같은 층 조건 맞는 다른 회의실 → 다른 층, 최대 2개.
 * anchors는 "같은 회의실"로 볼 회의실이에요. 처음 찾기에선 조건 맞는 회의실 모두, 막혔을 땐 고른 회의실 하나예요.
 */
export function alternativeSlots(input: {
  rooms: RoomRow[];
  busy: BusyRow[];
  query: RoomQuery;
  start: number;
  end: number;
  now: number;
  anchors: RoomRow[];
  floor?: string | undefined;
  home?: string | undefined;
}): Slot[] {
  const { rooms, busy, query, start, end, now, anchors, floor, home } = input;
  const length = end - start;
  const earliest = Math.max(kstToEpoch(query.date, DAY_OPEN), now);
  const latest = kstToEpoch(query.date, DAY_CLOSE);

  const shifted: { slot: Slot; steps: number; order: number }[] = [];
  anchors.forEach((room, order) => {
    for (const dir of [-1, 1] as const) {
      for (let steps = 1; steps <= MAX_SHIFT_STEPS; steps++) {
        const s = start + dir * steps * STEP_MINUTES * MINUTE;
        const e = s + length;
        if (dir < 0 ? s < earliest : e > latest) break;
        if (s < earliest || e > latest) continue;
        if (isFree(busy, room.id, s, e)) {
          shifted.push({ slot: makeSlot(room, s, e, query, `같은 회의실 ${steps * STEP_MINUTES}분 ${dir < 0 ? '앞' : '뒤'}`), steps, order });
          break;
        }
      }
    }
  });
  shifted.sort((a, b) => a.steps - b.steps || a.order - b.order);

  const anchorIds = new Set(anchors.map((r) => r.id));
  const others = rooms.filter((r) => !anchorIds.has(r.id) && fitsPeopleAndEquipment(r, query) && isFree(busy, r.id, start, end)).sort(rankFor(home));
  const sameFloor = others.filter((r) => r.floor === floor).map((r) => makeSlot(r, start, end, query, '같은 층 다른 회의실'));
  const otherFloor = others.filter((r) => r.floor !== floor).map((r) => makeSlot(r, start, end, query, '다른 층'));

  const seen = new Set<string>();
  return [...shifted.map((x) => x.slot), ...sameFloor, ...otherFloor]
    .map((s) => markHome(s, home))
    .filter((s) => {
      const key = `${s.room.id}@${s.start}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_ALTERNATIVES);
}
