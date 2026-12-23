import type {
  Card,
  CardAction,
  LoanKind,
  MyReservation,
  MyReservationsResponse,
  OpsSettings,
  RoomCancelResponse,
  RoomCandidate,
  RoomCardsResponse,
  RoomDayResponse,
  RoomListItem,
  RoomListResponse,
  RoomSlotRequest,
  RoomStatus,
  RoomQuery,
  RoomSearchResult,
  Slots,
} from '@one-line-desk/shared';
import { dayLabel, kstDate, kstTime, kstToEpoch } from '@one-line-desk/shared';
import type { AppContext } from '../../context';
import type { AccessEntry } from '../../core/access-record';
import type { Queryable } from '../../core/db';
import { DeskError } from '../../core/errors';
import type { ExecOutcome, PlanHandler } from '../../core/module';
import { isJointMeeting, otherTeamsIn, type TeamPresence, teamPresence } from '../../core/home-team';
import { linkCard } from '../../core/router';
import type { DeskUser } from '../../core/user';
import {
  blockedCard,
  cancelAction,
  cancelledCard,
  CONFIRM_LINE,
  conditionsCard,
  confirmedCard,
  noFreeCard,
  overlapCard,
  roomTakenCard,
  icsPath,
  inviteAction,
  remindOf,
  roomLine,
  roomTimeCard,
  slotCard,
  whenText,
} from './cards';
import { type CancelFollowUp, createInviteService, type InviteService } from './invites';
import { createJointService, type JointService, type JointTeam } from './joint';
import type { MockRoomLedger } from './ledger-adapter';
import {
  type BusyRow,
  busyBetween,
  countRooms,
  dayBlocks,
  fillRoomDetails,
  getRoom,
  insertLedger,
  insertReservation,
  listRooms,
  loanKindsByReservation,
  moveToHistory,
  myUpcoming,
  type ReservationRow,
  type RoomRow,
} from './repo';
import {
  alternativeSlots,
  checkQuery,
  DAY_CLOSE,
  DAY_OPEN,
  dayBounds,
  isFree,
  kstIso,
  makeSlot,
  MINUTE,
  type QueryCheck,
  RoomQuerySchema,
  type ReserveParams,
  ReserveParamsSchema,
  searchSlots,
  type Slot,
  WEEK,
} from './search';

// F2 회의실 찾고 확인 예약(ADR-03·06·14). 읽기(찾기·다시 확인)는 아무것도 쓰지 않고,
// 쓰기는 'rooms:reserve' plan(확인 시트 한 번)과 [취소] 고정 버튼뿐이에요.

type Owner = Pick<DeskUser, 'pseudonymId'>;
/** 매주 반복에서 뺀 주에 붙이는 [그날 ○○ 잡기] 버튼 수 상한(11/25) */
const MISSED_WEEK_ACTIONS = 4;
/** 찾는 사람: 내 층에서 가까운 회의실부터 보여 주고(home), 겹치는 내 예약을 알려 줘요(10/28). */
type Seeker = Pick<DeskUser, 'pseudonymId' | 'floor'>;

/** 예약·취소를 해도 되는 스위치 상태: 회의실 켬 + 회의실 쓰기 켬(R4). */
export function roomsWriteEnabled(s: OpsSettings): boolean {
  return s.modules.rooms === 'on' && s.roomsWrite;
}

/** "우리 팀 4명(6명 중 휴가 1명·자리비움 1명 빼고)". 수만 쓰고 이름은 쓰지 않아요(11/4). */
export function teamCountText(t: TeamPresence): string {
  const out = [t.leave ? `휴가 ${t.leave}명` : '', t.away ? `자리비움 ${t.away}명` : ''].filter(Boolean);
  return out.length ? `우리 팀 ${t.present}명(${t.total}명 중 ${out.join('·')} 빼고)` : `우리 팀 ${t.present}명`;
}

/** 인원을 말하지 않아 팀 인원으로 찾았을 때 머리줄(11/4). */
export function teamSizeHeadline(t: TeamPresence): string {
  return `인원을 말하지 않아 ${teamCountText(t)}으로 찾았어요`;
}

/** 여러 팀이 함께하는 회의인데 팀 이름이 없으면("합동 회의") 짐작하지 않고 물어요(11/4). */
export const JOINT_MEETING_HEADLINE = '여러 팀이 함께하는 회의는 인원을 알려 주세요';

/** "개발팀 4명 + 디자인팀 최대 3명 = 7명". 다른 팀은 근태를 읽지 않아 명단 인원(최대)이에요(ADR-28). */
export function jointCountText(teams: JointTeam[]): string {
  const parts = teams.map((t, i) => (i === 0 ? `${t.department} ${t.estimate}명` : `${t.department} 최대 ${t.estimate}명`));
  return `${parts.join(' + ')} = ${teams.reduce((n, t) => n + t.estimate, 0)}명`;
}

/** 여러 팀 회의 머리줄(ADR-28) */
export function jointHeadline(teams: JointTeam[]): string {
  return `여러 팀 회의라 ${jointCountText(teams)}으로 찾았어요. 예약하면 팀마다 회의 담당자에게 참석자를 골라 달라고 보내요`;
}

/** 매주 반복 확인 시트 줄(11/5): 잡을 날을 모두 적어요. */
function repeatSheetLine(start: number, weeks: number): string {
  const days = Array.from({ length: weeks }, (_, w) => dayLabel(kstDate(start + w * WEEK)));
  return `매주 같은 시간 ${weeks}번: ${days.join(' · ')} · 이미 예약된 주는 빼고 잡아요`;
}

function jointSheetLine(teams: JointTeam[]): string {
  return `예약하면 ${teams.map((t) => t.department).join('·')} 팀장·회의 담당자에게 참석자를 골라 달라고 보내요`;
}

/** 라우터 슬롯 → 조건. 길이가 없으면 운영 설정 기본값이에요(F2-1). */
export function slotsToQuery(slots: Slots, defaultMinutes: number): Partial<RoomQuery> {
  return {
    ...(slots.date ? { date: slots.date } : {}),
    ...(slots.start ? { start: slots.start } : {}),
    minutes: slots.minutes ?? defaultMinutes,
    ...(slots.people ? { people: slots.people } : {}),
    equipment: slots.equipment ?? [],
    ...(slots.floor ? { floor: slots.floor } : {}),
  };
}

function toCandidate(s: Slot): RoomCandidate {
  // 칸을 하나씩 골라요. 정원·장비·설비는 회의실 정보라 넣고, 예약자·회의 제목·방별 일정은 없어요(ADR-14).
  return {
    roomId: s.room.id,
    roomName: s.room.name,
    floor: s.room.floor,
    start: kstIso(s.start),
    end: kstIso(s.end),
    matched: [...s.matched],
    capacity: s.room.capacity,
    equipment: [...s.room.equipment],
    facilities: [...s.room.facilities],
  };
}

/**
 * 후보가 하나도 없을 때 까닭(MCP가 사람에게 설명해요). 정원 → 장비 → 층 순서로 걸러 보고,
 * 조건에 맞는 회의실이 있는데도 없으면 그 시간에 모두 예약된 거예요.
 */
function emptyReasonOf(rooms: RoomRow[], q: RoomQuery, alternatives: number): NonNullable<RoomSearchResult['emptyReason']> {
  const big = rooms.filter((r) => r.capacity >= q.people);
  if (!big.length) {
    const largest = Math.max(0, ...rooms.map((r) => r.capacity));
    return { code: 'too-many-people', message: `정원이 ${q.people}명 이상인 회의실이 없어요. 가장 큰 회의실은 ${largest}명이에요` };
  }
  const equipped = big.filter((r) => q.equipment.every((e) => r.equipment.includes(e)));
  if (!equipped.length)
    return { code: 'no-equipment', message: `${q.people}명이 들어가는 회의실 중에 장비(${q.equipment.join('·')})를 모두 갖춘 회의실이 없어요` };
  if (q.floor && !equipped.some((r) => r.floor === q.floor)) {
    return { code: 'no-floor', message: `${q.floor}에는 조건에 맞는 회의실이 없어요. 층을 빼고 다시 찾아 주세요` };
  }
  const tail = alternatives ? ' 가까운 시간 대안을 함께 보냈어요' : ' 다른 시간으로 다시 찾아 주세요';
  return { code: 'all-booked', message: `조건에 맞는 회의실이 그 시간에 모두 예약돼 있어요.${tail}` };
}

/** 두 회의실이 몇 층 떨어졌는지 */
const floorGap = (a: RoomRow, b: RoomRow) => Math.abs(parseInt(a.floor, 10) - parseInt(b.floor, 10)) || 0;

/** 층 번호 순, 같은 층이면 회의실 번호(ID) 순 */
function byFloorThenId(a: RoomRow, b: RoomRow): number {
  return parseInt(a.floor, 10) - parseInt(b.floor, 10) || a.id.localeCompare(b.id);
}

/** 자정은 "24:00"으로 보여 줘요. */
function clockOf(at: number, dayEnd: number): string {
  return at >= dayEnd ? '24:00' : kstTime(at);
}

/**
 * 고른 날 회의실 상태. 오늘이면 지금 시각으로 "비어 있음(다음 예약 HH:MM)" 또는 "사용 중(HH:MM부터 비어요)",
 * 다른 날이면 그날 예약 수예요. 이어진 예약은 하나로 이어 보고 비는 시각을 계산해요.
 */
function roomStatus(roomId: string, busy: BusyRow[], date: string, now: number): RoomStatus {
  const blocks = busy.filter((b) => b.roomId === roomId).sort((a, b) => a.start - b.start);
  if (date !== kstDate(now)) return { kind: 'day', bookings: blocks.length };
  const current = blocks.find((b) => b.start <= now && now < b.end);
  if (current) {
    let freeAt = current.end;
    for (const b of blocks) if (b.start <= freeAt && b.end > freeAt) freeAt = b.end;
    return { kind: 'busy-now', freeAt: clockOf(freeAt, dayBounds(date).to) };
  }
  const next = blocks.find((b) => b.start > now);
  return { kind: 'free-now', nextBusyAt: next ? kstTime(next.start) : null };
}

function toListItem(r: RoomRow, busy: BusyRow[], date: string, now: number): RoomListItem {
  // 칸을 하나씩 골라요. 예약자·회의 제목은 처음부터 없어요(ADR-06).
  return {
    id: r.id,
    name: r.name,
    floor: r.floor,
    capacity: r.capacity,
    equipment: [...r.equipment],
    facilities: [...r.facilities],
    photoUrl: r.photoUrl,
    status: roomStatus(r.id, busy, date, now),
    repairs: [...r.repairs],
  };
}

interface CardsOptions {
  headline: string;
  evidence: string;
  aiSummarized: boolean;
  wrong?: boolean;
  /** 여러 팀 회의면 예약 제안에 팀 목록을 담아요(ADR-28). */
  joint?: JointTeam[];
  /** 매주 반복(11/5): 첫 주를 포함한 횟수. 후보 카드의 제안에 담고 카드에 "반복" 칸을 붙여요. */
  repeatWeeks?: number;
  /** 여러 단계 plan(ADR-32 초안): 회의실과 같이 빌릴 장비 종류. 후보 카드의 제안에 담아요. */
  loanKinds?: LoanKind[];
}

/** 묶음 plan 안에서 장비 하나를 빌리는 함수(RoomEquipment.rentInPlan). 모듈이 만들 때 넣어요(서로 가져오지 않게). */
export type BundleRenter = (
  q: Queryable,
  user: DeskUser,
  now: number,
  parentPlanId: string,
  p: { kind: LoanKind; start: string; end: string; reservationId?: string },
) => Promise<ExecOutcome>;

/** 빠진 조건 되묻기 · 고칠 조건 안내. 조건 칩 카드에 빠진 칸을 "알려 주세요"로 보여 줘요(F2-1). */
function askAgainCard(check: Extract<QueryCheck, { ok: false }>, o: CardsOptions): Card {
  const headline = check.problem ?? `빠진 조건이 있어요: ${check.missing.join('·')}`;
  return conditionsCard(check.query, { ...o, headline });
}

export class RoomDesk {
  /** 회의 참석자 초대(ADR-17) */
  readonly invites: InviteService;
  /** 여러 팀 회의 참석자 고르기(ADR-28) */
  readonly joint: JointService;
  /** 여러 단계 plan(ADR-32 초안)에서 장비를 같이 빌릴 때 써요. */
  bundleRent?: BundleRenter;

  constructor(
    private readonly ctx: AppContext,
    readonly ledger: MockRoomLedger,
  ) {
    this.invites = createInviteService(ctx);
    this.joint = createJointService(ctx, this.invites);
  }

  /** 비어 있을 때만 모의 장부를 넣어요. 이미 있으면 비어 있는 사진·설비만 채워요. */
  async seed(): Promise<void> {
    if ((await countRooms(this.ctx.db)) > 0) {
      await fillRoomDetails(this.ctx.db, this.ledger.rooms());
      return;
    }
    const rooms = this.ledger.rooms();
    const bookings = this.ledger.bookings(this.ctx.now());
    await this.ctx.db.tx((q) => insertLedger(q, rooms, bookings));
  }

  // ── 찾기(읽기만) ─────────────────────────────────────────────

  private async load(q: Queryable, date: string): Promise<{ rooms: RoomRow[]; busy: Awaited<ReturnType<typeof busyBetween>> }> {
    const { from, to } = dayBounds(date);
    return { rooms: await listRooms(q), busy: await busyBetween(q, from, to) };
  }

  /**
   * 매주 반복에서 이미 예약돼 있어 뺀 주마다 같은 시간에 빈 다른 회의실 1순위를 찾아 [그날 ○○ 잡기] 제안 버튼으로 돌려줘요(11/25).
   * 조건(인원·장비·층)은 처음 찾을 때와 같아요. 빈 곳이 없는 주는 버튼이 없어요. 버튼은 많아야 MISSED_WEEK_ACTIONS개예요.
   */
  private async missedWeekActions(
    q: Queryable,
    user: Pick<DeskUser, 'pseudonymId' | 'floor'>,
    query: RoomQuery,
    weeks: { start: number; end: number }[],
    now: number,
  ): Promise<CardAction[]> {
    if (!this.ctx.ops.get().roomsWrite) return [];
    const out: CardAction[] = [];
    for (const w of weeks.slice(0, MISSED_WEEK_ACTIONS)) {
      const date = kstDate(w.start);
      const weekQuery = { ...query, date };
      const { rooms, busy } = await this.load(q, date);
      const best = searchSlots({ rooms, busy, query: weekQuery, start: w.start, end: w.end, now, home: user.floor }).candidates[0];
      if (best) out.push(this.primaryFor(user, best, weekQuery, `${dayLabel(date)} ${best.room.name} 잡기`));
    }
    return out;
  }

  /** 카드 주 버튼. 쓰기가 꺼졌으면 그룹웨어 링크예요. 제안 토큰은 서명만 하고 DB에 쓰지 않아요. */
  private primaryFor(user: Owner, slot: Slot, query: RoomQuery, text: string, joint?: JointTeam[], repeatWeeks?: number, loanKinds?: LoanKind[]): CardAction {
    const s = this.ctx.ops.get();
    if (!s.roomsWrite) return { type: 'link', text: '그룹웨어에서 예약하기', href: s.links.rooms };
    return {
      type: 'propose',
      text,
      ...(!joint?.length && !repeatWeeks ? { oneTap: true } : {}),
      proposalToken: this.propose(user, {
        roomId: slot.room.id,
        start: kstIso(slot.start),
        end: kstIso(slot.end),
        query,
        ...(joint?.length ? { joint } : {}),
        ...(repeatWeeks ? { repeatWeeks } : {}),
        ...(loanKinds?.length && !repeatWeeks ? { loanKinds } : {}),
      }),
    };
  }

  private propose(user: Owner, params: ReserveParams): string {
    const parsed = ReserveParamsSchema.safeParse(params);
    if (!parsed.success) throw new DeskError('bad-request', 400, '예약을 제안할 수 없는 조건이에요');
    return this.ctx.plans.propose(user, 'rooms', 'reserve', parsed.data);
  }

  private slotCards(
    user: Owner,
    slots: Slot[],
    query: RoomQuery,
    o: {
      checkedAt: number;
      aiSummarized: boolean;
      alternative: boolean;
      text: string;
      joint?: JointTeam[];
      repeatWeeks?: number;
      loanKinds?: LoanKind[];
    },
  ): Card[] {
    return slots.map((slot) => {
      const card = slotCard(slot, {
        checkedAt: o.checkedAt,
        aiSummarized: o.aiSummarized,
        alternative: o.alternative,
        primary: this.primaryFor(user, slot, query, o.text, o.joint, o.repeatWeeks, o.loanKinds),
      });
      // 여러 단계 plan(ADR-32 초안): 회의실을 고르면 장비도 같은 확인 시트에서 같이 빌려요.
      if (o.loanKinds?.length && !o.repeatWeeks) card.fields.push({ name: '같이 빌릴 장비', value: `${o.loanKinds.join(' · ')} · 확인 한 번으로 같이 해요` });
      // 매주 반복이면 몇 주를 잡는지 카드에 적어요. 이미 예약된 주는 실행할 때 빼고 알려요(11/5).
      if (o.repeatWeeks) card.fields.push({ name: '반복', value: `매주 같은 시간 ${o.repeatWeeks}번 · 이미 예약된 주는 빼고 잡아요` });
      return card;
    });
  }

  /**
   * 읽기 도구 rooms_earliest_free(ADR-33 초안): 그날 from 뒤로 30분 단위로 조건에 맞는 가장 빠른 빈 시간이에요.
   * 하루 영업 시간(09:00~18:00 안에서 끝나는 회의)만 봐요. 지난 시각은 건너뛰어요. 아무것도 쓰지 않아요.
   */
  async earliestFree(
    date: string,
    from: string,
    minutes: number,
    people: number,
    now = this.ctx.now(),
    home?: string,
  ): Promise<{ start: string; rooms: string[] } | null> {
    const { rooms, busy } = await this.load(this.ctx.db, date);
    const [fh, fm] = from.split(':').map(Number) as [number, number];
    let at = Math.max(9 * 60, fh * 60 + fm);
    at = Math.ceil(at / 30) * 30;
    for (; at + minutes <= 18 * 60; at += 30) {
      const start = `${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')}`;
      const s = kstToEpoch(date, start);
      if (s < now) continue;
      const query: RoomQuery = { date, start, minutes, people, equipment: [] };
      const found = searchSlots({ rooms, busy, query, start: s, end: s + minutes * MINUTE, now, home }).candidates;
      if (found.length) return { start, rooms: found.slice(0, 3).map((c) => c.room.name) };
    }
    return null;
  }

  /**
   * 그날 from 뒤로 조건(인원·길이)에 맞는 회의실이 하나라도 비어 있는 시작 시각 전부(정시 1시간 단위, 12/21 되묻기 버튼).
   * 하루 영업 시간(09:00~18:00 안에서 끝나는 회의)만, 지난 시각은 빼요. 아무것도 쓰지 않아요.
   */
  async freeStarts(date: string, from: string, minutes: number, people: number, now = this.ctx.now(), home?: string): Promise<string[]> {
    const { rooms, busy } = await this.load(this.ctx.db, date);
    const [fh, fm] = from.split(':').map(Number) as [number, number];
    const out: string[] = [];
    for (let at = Math.ceil(Math.max(9 * 60, fh * 60 + fm) / 60) * 60; at + minutes <= 18 * 60; at += 60) {
      const start = `${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')}`;
      const s = kstToEpoch(date, start);
      if (s < now) continue;
      const query: RoomQuery = { date, start, minutes, people, equipment: [] };
      if (searchSlots({ rooms, busy, query, start: s, end: s + minutes * MINUTE, now, home }).candidates.length) out.push(start);
    }
    return out;
  }

  /** 채팅으로 바로 잡은 뒤 같은 시간·조건에 비어 있는 다른 회의실(11/5). 바꾸기 버튼에 써요. */
  async otherFree(partial: Partial<RoomQuery>, exceptRoomId: string, now = this.ctx.now(), home?: string, limit = 2): Promise<RoomRow[]> {
    const check = checkQuery(partial, now);
    if (!check.ok) return [];
    const { rooms, busy } = await this.load(this.ctx.db, check.query.date);
    return searchSlots({ rooms, busy, query: check.query, start: check.start, end: check.end, now, home })
      .candidates.filter((s) => s.room.id !== exceptRoomId)
      .slice(0, limit)
      .map((s) => s.room);
  }

  /** 이 구간과 겹치는 내 앞으로의 예약. 겹쳐도 막지는 않고 알려만 줘요(10/28 사용성 점검). */
  async myOverlaps(user: Owner, start: number, end: number, now = this.ctx.now(), q: Queryable = this.ctx.db): Promise<ReservationRow[]> {
    return (await myUpcoming(q, user.pseudonymId, now)).filter((r) => r.start < end && start < r.end);
  }

  /** 겹치는 내 예약이 있으면 맨 앞에 안내 카드를 붙여요. */
  private async withOverlap(user: Owner, start: number, end: number, now: number, cards: Card[]): Promise<Card[]> {
    const mine = await this.myOverlaps(user, start, end, now);
    return mine.length ? [overlapCard(mine, roomsWriteEnabled(this.ctx.ops.get())), ...cards] : cards;
  }

  /**
   * 조건 → 카드. 빠진 값이면 되묻고, 후보가 없으면 "그 시간엔 빈 회의실이 없어요" + 대안이에요(F2-1~3).
   * 휴대폰에서 후보가 먼저 보이게 후보 카드 → 조건 칩 카드 순서예요. 내 층에서 가까운 회의실부터이고, 겹치는 내 예약은 맨 앞에 알려요(10/28).
   */
  async cards(partial: Partial<RoomQuery>, user: Seeker, o: CardsOptions, now = this.ctx.now()): Promise<{ checkedAt: number; cards: Card[]; found: boolean }> {
    const check = checkQuery(partial, now);
    if (!check.ok) return { checkedAt: now, cards: [askAgainCard(check, o)], found: false };

    const { rooms, busy } = await this.load(this.ctx.db, check.query.date);
    const found = searchSlots({ rooms, busy, query: check.query, start: check.start, end: check.end, now, home: user.floor });
    const cond = conditionsCard(check.query, o);
    if (found.candidates.length) {
      return {
        checkedAt: now,
        cards: await this.withOverlap(user, check.start, check.end, now, [
          ...this.slotCards(user, found.candidates, check.query, {
            checkedAt: now,
            aiSummarized: o.aiSummarized,
            alternative: false,
            text: '이 회의실로 예약',
            joint: o.joint,
            repeatWeeks: o.repeatWeeks,
            loanKinds: o.loanKinds,
          }),
          cond,
        ]),
        found: true,
      };
    }
    return {
      checkedAt: now,
      cards: await this.withOverlap(user, check.start, check.end, now, [
        noFreeCard(check.start, check.end, found.alternatives.length, now),
        ...this.slotCards(user, found.alternatives, check.query, {
          checkedAt: now,
          aiSummarized: o.aiSummarized,
          alternative: true,
          text: '이 회의실로 예약',
          joint: o.joint,
        }),
        cond,
      ]),
      found: false,
    };
  }

  /**
   * 인원을 말하지 않으면(11/4 사용자 결정, 모든 팀) 내 팀(같은 부서 재직자, 나 포함)에서 그 회의 시간에 휴가·자리비움인 사람을 뺀 수로 찾아요.
   * 그래서 올 사람이 5명이면 정원 4명 이하 회의실은 후보에서 빠져요. 수만 세고 이름·종류는 쓰지 않아요(core/home-team.ts teamPresence).
   * 여러 팀이 함께하는 회의(말·다른 부서 이름)는 짐작하지 않고 인원을 되물어요(joint). 명단을 못 읽으면 그대로 두고 되물어요.
   */
  async withTeamSize(
    partial: Partial<RoomQuery>,
    user: DeskUser,
    text: string,
    from: Pick<AccessEntry, 'ip' | 'requestId'> = {},
  ): Promise<{ query: Partial<RoomQuery>; team: TeamPresence | null; joint: boolean; teams: JointTeam[] | null }> {
    const none = { team: null, joint: false, teams: null };
    if (partial.people || !user.department) return { query: partial, ...none };
    const departments = await this.ctx.adapters.directory.departments().catch(() => [] as string[]);
    const start = partial.date && partial.start ? kstToEpoch(partial.date, partial.start) : NaN;
    const meeting = Number.isNaN(start) || !partial.minutes ? null : { date: partial.date!, start, end: start + partial.minutes * MINUTE };
    if (isJointMeeting(text, user.department, departments)) {
      // 여러 팀 회의(ADR-28): 말한 팀이 있으면 우리 팀(올 사람) + 그 팀(명단 인원, 최대)으로 짐작하고, 예약하면 팀마다 고르기를 보내요.
      const others = otherTeamsIn(text, user.department, departments);
      if (!others.length) return { query: partial, team: null, joint: true, teams: null };
      const own = await teamPresence(this.ctx, user, meeting, from);
      const sizes = await Promise.all(
        others.map((d) =>
          this.ctx.adapters.directory
            .departmentMembers(d, 200)
            .then((m) => m.length)
            .catch(() => 0),
        ),
      );
      const teams: JointTeam[] = [
        { department: user.department, estimate: own?.present ?? 1 },
        ...others.map((d, i) => ({ department: d, estimate: sizes[i]! })),
      ];
      const people = Math.min(
        200,
        Math.max(
          1,
          teams.reduce((n, t) => n + t.estimate, 0),
        ),
      );
      return { query: { ...partial, people }, team: null, joint: true, teams };
    }
    const team = await teamPresence(this.ctx, user, meeting, from);
    if (!team) return { query: partial, ...none };
    return { query: { ...partial, people: team.present }, team, joint: false, teams: null };
  }

  // ── 둘러보기(10/26): 회의실 카드 목록 · 회의실 자세히 · 이 회의실 이 시간(읽기만) ──────────

  /** 회의실 카드 목록과 고른 날 상태. 회의실이 켜져 있지 않으면 그룹웨어 링크만 줘요(R4). */
  async directory(date: string): Promise<RoomListResponse> {
    const now = this.ctx.now();
    const s = this.ctx.ops.get();
    const base = { checkedAt: kstIso(now), date, mock: this.ledger.capabilities.mock };
    if (s.modules.rooms !== 'on') return { ...base, linkOnly: true, link: s.links.rooms, rooms: [] };
    const { rooms, busy } = await this.load(this.ctx.db, date);
    return { ...base, linkOnly: false, rooms: rooms.sort(byFloorThenId).map((r) => toListItem(r, busy, date, now)) };
  }

  /** 회의실 자세히: 설비·지금 상태·하루 일정. 남의 예약은 "예약됨"만, 취소는 내 예약에만 붙어요(ADR-06). */
  async day(user: Owner, roomId: string, date: string): Promise<RoomDayResponse> {
    const now = this.ctx.now();
    const s = this.ctx.ops.get();
    if (s.modules.rooms !== 'on') throw new DeskError('feature-off', 403, '지금은 이 기능이 꺼져 있어요');
    const room = await getRoom(this.ctx.db, roomId);
    if (!room) throw new DeskError('not-found', 404, '없는 회의실이에요');
    const { from, to } = dayBounds(date);
    const rows = await dayBlocks(this.ctx.db, roomId, from, to, user.pseudonymId);
    const busy: BusyRow[] = rows.map((b) => ({ roomId, start: b.start, end: b.end }));
    const canCancel = roomsWriteEnabled(s);
    return {
      checkedAt: kstIso(now),
      date,
      open: DAY_OPEN,
      close: DAY_CLOSE,
      room: toListItem(room, busy, date, now),
      blocks: rows.map((b) => ({
        start: kstTime(Math.max(b.start, from)),
        end: clockOf(Math.min(b.end, to), to),
        mine: b.mine,
        ...(b.mine && b.reservationId && canCancel
          ? { cancel: cancelAction({ id: b.reservationId, roomId, roomName: room.name, floor: room.floor, start: b.start, end: b.end }) }
          : {}),
      })),
    };
  }

  /** 회의실 자세히에서 고른 시간: 비면 [이 시간으로 예약] 카드, 차 있으면 같은 회의실 가까운 시간 대안이에요. 아무것도 쓰지 않아요. */
  async slotForRoom(user: Owner, roomId: string, req: RoomSlotRequest): Promise<RoomCardsResponse> {
    const now = this.ctx.now();
    const s = this.ctx.ops.get();
    if (s.modules.rooms !== 'on') return { checkedAt: kstIso(now), cards: [linkCard('rooms', s.links.rooms)] };
    const room = await getRoom(this.ctx.db, roomId);
    if (!room) throw new DeskError('not-found', 404, '없는 회의실이에요');
    const check = checkQuery({ date: req.date, start: req.start, minutes: req.minutes, people: 1, equipment: [] }, now);
    if (!check.ok) return { checkedAt: kstIso(now), cards: [roomTimeCard(check.problem ?? '시간을 골라 주세요')] };
    const { busy } = await this.load(this.ctx.db, req.date);
    const picked = (slot: Slot): Slot => ({ ...slot, matched: [`정원 ${room.capacity}명`, ...room.equipment] });
    if (isFree(busy, room.id, check.start, check.end)) {
      const slot = picked(makeSlot(room, check.start, check.end, check.query));
      return {
        checkedAt: kstIso(now),
        cards: await this.withOverlap(
          user,
          check.start,
          check.end,
          now,
          this.slotCards(user, [slot], check.query, { checkedAt: now, aiSummarized: false, alternative: false, text: '이 시간으로 예약' }),
        ),
      };
    }
    const alternatives = alternativeSlots({
      rooms: [room],
      busy,
      query: check.query,
      start: check.start,
      end: check.end,
      now,
      anchors: [room],
      floor: room.floor,
    }).map(picked);
    return {
      checkedAt: kstIso(now),
      cards: [
        roomTakenCard(room, check.start, check.end, alternatives.length, now),
        ...this.slotCards(user, alternatives, check.query, { checkedAt: now, aiSummarized: false, alternative: true, text: '이 시간으로 예약' }),
      ],
    };
  }

  /** MCP rooms_find_free가 불러요(ADR-14). LLM·DB 쓰기·사용자 없음. 최대 3개 + 없으면 대안 최대 2개. */
  async findFree(input: RoomQuery): Promise<RoomSearchResult> {
    // 도구 입력은 길이·장비가 선택 칸이에요(tool-registry). 비면 운영 설정 기본값·빈 목록으로 채워요.
    const parsed = RoomQuerySchema.safeParse({
      ...input,
      minutes: input.minutes ?? this.ctx.ops.get().values.defaultMeetingMinutes,
      equipment: input.equipment ?? [],
    });
    if (!parsed.success) throw new DeskError('bad-request', 400, '조건 형식이 맞지 않아요');
    const now = this.ctx.now();
    const base = { checkedAt: kstIso(now), mock: this.ledger.capabilities.mock };
    const check = checkQuery(parsed.data, now);
    if (!check.ok) {
      const message =
        check.code === 'past'
          ? `이미 지난 시간이에요(현황 ${kstTime(now)} 기준). 지금 이후 시각으로 다시 찾아 주세요`
          : (check.problem ?? '조건을 알아보지 못했어요');
      return { ...base, candidates: [], alternatives: [], emptyReason: { code: check.code ?? 'bad-time', message } };
    }
    const { rooms, busy } = await this.load(this.ctx.db, check.query.date);
    const found = searchSlots({ rooms, busy, query: check.query, start: check.start, end: check.end, now });
    const result: RoomSearchResult = { ...base, candidates: found.candidates.map(toCandidate), alternatives: found.alternatives.map(toCandidate) };
    if (!found.candidates.length) result.emptyReason = emptyReasonOf(rooms, check.query, found.alternatives.length);
    return result;
  }

  /** MCP 앱 확인 링크용 제안 토큰(M3). 서명만 하고 DB에 쓰지 않아요. */
  proposeReservation(user: Owner, c: { roomId: string; start: string; end: string; query: RoomQuery }): string {
    return this.propose(user, { roomId: c.roomId, start: c.start, end: c.end, query: c.query });
  }

  /**
   * 앱 확인 링크 다시 확인(M3, ADR-14). 토큰 주인만 열고, 링크를 연 것만으로는 아무것도 쓰지 않아요.
   * 만료면 같은 조건으로 다시 찾고, 그 회의실이 아직 비면 그 회의실 카드 한 장(새 토큰), 찼으면 안내 카드 + 대안이에요.
   */
  async recheck(user: DeskUser, token: string): Promise<RoomCardsResponse> {
    const opened = this.ctx.plans.peek(user, token);
    if (opened.module !== 'rooms' || opened.action !== 'reserve') throw new DeskError('bad-request', 400, '회의실 예약 링크가 아니에요');
    const p = ReserveParamsSchema.parse(opened.params);
    const now = this.ctx.now();
    const settings = this.ctx.ops.get();
    if (settings.modules.rooms !== 'on') return { checkedAt: kstIso(now), cards: [linkCard('rooms', settings.links.rooms)] };

    // 링크의 조건은 우리 AI가 뽑은 게 아니라서(Claude가 넘긴 값) "AI 정리"를 붙이지 않아요.
    const linkOptions = { evidence: '앱 확인 링크의 조건 · 칩을 고치면 다시 찾아요', aiSummarized: false };
    const start = Date.parse(p.start);
    const end = Date.parse(p.end);
    if (opened.expired || start < now) {
      const again = await this.cards(p.query, user, { ...linkOptions, headline: '시간이 지나 다시 찾았어요' }, now);
      return { checkedAt: kstIso(now), cards: again.cards };
    }

    const { rooms, busy } = await this.load(this.ctx.db, p.query.date);
    const room = rooms.find((r) => r.id === p.roomId);
    const cond = conditionsCard(p.query, { ...linkOptions, headline: '이 조건으로 다시 확인했어요' });
    if (room && isFree(busy, room.id, start, end)) {
      const card = this.slotCards(user, [makeSlot(room, start, end, p.query)], p.query, {
        checkedAt: now,
        aiSummarized: false,
        alternative: false,
        text: '이 회의실로 예약',
      });
      return { checkedAt: kstIso(now), cards: await this.withOverlap(user, start, end, now, [...card, cond]) };
    }
    const alternatives = alternativeSlots({
      rooms,
      busy,
      query: p.query,
      start,
      end,
      now,
      anchors: room ? [room] : [],
      floor: room?.floor ?? p.query.floor,
      home: user.floor,
    });
    return {
      checkedAt: kstIso(now),
      cards: await this.withOverlap(user, start, end, now, [
        noFreeCard(start, end, alternatives.length, now),
        ...this.slotCards(user, alternatives, p.query, { checkedAt: now, aiSummarized: false, alternative: true, text: '이 회의실로 예약' }),
        cond,
      ]),
    };
  }

  /**
   * 채팅 자동 예약(ADR-19)에 쓸 회의실 하나. 회의실을 말했으면 그 회의실이 조건에 맞고 비었을 때만, 아니면 서버가 고른 1순위 후보예요.
   * 빈 회의실이 없으면 null이에요. 다른 시간·회의실을 자동으로 잡지 않아요. 아무것도 쓰지 않아요.
   */
  async pickForAuto(partial: Partial<RoomQuery>, roomId: string | null, now = this.ctx.now(), home?: string): Promise<ReserveParams | null> {
    const check = checkQuery(partial, now);
    if (!check.ok) return null;
    const q = check.query;
    const { rooms, busy } = await this.load(this.ctx.db, q.date);
    let slot: Slot | undefined;
    if (roomId) {
      const room = rooms.find((r) => r.id === roomId);
      const fits = room && room.capacity >= q.people && q.equipment.every((e) => room.equipment.includes(e));
      if (room && fits && isFree(busy, room.id, check.start, check.end)) slot = makeSlot(room, check.start, check.end, q);
    } else {
      slot = searchSlots({ rooms, busy, query: q, start: check.start, end: check.end, now, home }).candidates[0];
    }
    if (!slot) return null;
    return ReserveParamsSchema.parse({ roomId: slot.room.id, start: kstIso(slot.start), end: kstIso(slot.end), query: q });
  }

  // ── 쓰기: 확인 시트 한 번(plan)과 [취소] 고정 버튼 ─────────────────

  /** 'rooms:reserve' plan 처리기(ADR-03). 실행은 plan 트랜잭션 q로만 해요. */
  reserveHandler(): PlanHandler<ReserveParams> {
    return {
      module: 'rooms',
      action: 'reserve',
      schema: ReserveParamsSchema,
      enabled: roomsWriteEnabled,
      // 채팅 명령("내일 3시 6명 잡아 줘")이면 확인 시트 없이 실행해요(ADR-19).
      autoAllowed: true,
      // 카드 버튼이 곧 확인(12/21 임시): 카드에 방·시간·장비가 다 보여요. 여러 팀 회의·매주 반복은 시트로 한 번 더 봐요.
      oneTap: (p) => !p.joint?.length && !p.repeatWeeks,
      sheet: async (p, user) => {
        const room = await getRoom(this.ctx.db, p.roomId);
        const start = Date.parse(p.start);
        const end = Date.parse(p.end);
        const mine = await this.myOverlaps(user, start, end);
        // 여러 단계 plan(ADR-32 초안): 장비를 같이 빌리면 단계를 번호로 보여 줘요.
        const bundle = p.loanKinds?.length && !p.repeatWeeks ? p.loanKinds : null;
        return {
          title: bundle ? '회의실 예약과 장비 대여를 한 번에 할까요?' : '이 회의실로 예약할까요?',
          lines: [
            ...(bundle
              ? [
                  `① 회의실 예약: ${room ? `${room.name} · ${room.floor}` : p.roomId}`,
                  whenText(start, end),
                  `② 장비 빌리기: ${bundle.join(' · ')} (회의 시간 동안)`,
                ]
              : [room ? `${room.name} · ${room.floor}` : p.roomId, whenText(start, end)]),
            ...mine.map((r) => `이 시간에 이미 내 예약이 있어요: ${r.roomName} · ${r.floor} ${whenText(r.start, r.end)}`),
            ...(p.joint?.length ? [jointSheetLine(p.joint)] : []),
            ...(p.repeatWeeks ? [repeatSheetLine(start, p.repeatWeeks)] : []),
            CONFIRM_LINE,
          ],
          confirmLabel: bundle ? '예약하고 빌리기' : '예약하기',
          note: bundle
            ? '누르는 순간 순서대로 다시 확인해요. 회의실이 막히면 아무것도 하지 않고, 장비가 남지 않았으면 회의실만 잡고 알려 드려요'
            : '[예약하기]를 누르는 순간 빈 회의실인지 다시 확인해요',
        };
      },
      execute: async (p, ex) => {
        const start = Date.parse(p.start);
        const end = Date.parse(p.end);
        const room = await getRoom(ex.q, p.roomId);
        // 확정 = 재확인(ADR-06): 겹침 제약이 막으면 아무것도 넣지 않아요. 확인하는 사이 시작 시각이 지났으면 넣지 않아요.
        const id =
          room && start >= ex.now ? await insertReservation(ex.q, { roomId: room.id, start, end, pseudonymId: ex.user.pseudonymId, planId: ex.planId }) : null;
        if (room && id) {
          const row: ReservationRow = { id, roomId: room.id, roomName: room.name, floor: room.floor, start, end };
          // 여러 팀 회의면 같은 트랜잭션에서 팀마다 참석자 고르기 요청을 보내요(ADR-28).
          if (p.joint?.length) await this.joint.open(ex.q, ex.user, id, p.joint, { start, end, roomName: room.name }, ex.now);
          const card = confirmedCard(row, ex.now);
          // 여러 단계 plan(ADR-32 초안): 회의실을 잡은 같은 트랜잭션에서 장비를 하나씩 빌려요. 못 빌린 장비는 알리고 회의실은 그대로예요.
          if (p.loanKinds?.length && !p.repeatWeeks && this.bundleRent) {
            const got: string[] = [];
            const missed: string[] = [];
            for (const kind of p.loanKinds) {
              const out = await this.bundleRent(ex.q, ex.user, ex.now, ex.planId, { kind, start: p.start, end: p.end, reservationId: id });
              (out.status === 'done' ? got : missed).push(kind);
            }
            if (got.length) {
              card.headline = '예약하고 장비도 빌렸어요';
              card.fields.push({ name: '같이 빌린 장비', value: `${got.join(' · ')} · 회의를 취소하면 같이 취소돼요` });
            }
            if (missed.length) card.fields.push({ name: '못 빌린 장비', value: `${missed.join(' · ')} · 그 시간에 남은 게 없어요. 회의실은 잡았어요` });
          }
          // 매주 반복(11/5): 같은 회의실·같은 시간으로 다음 주들도 잡아요. 이미 예약된 주는 넣지 않고(겹침 제약) 알려요.
          if (p.repeatWeeks) {
            const booked = [dayLabel(kstDate(start))];
            const skipped: string[] = [];
            const missedWeeks: { start: number; end: number }[] = [];
            for (let w = 1; w < p.repeatWeeks; w += 1) {
              const s = start + w * WEEK;
              const e = end + w * WEEK;
              const got = await insertReservation(ex.q, {
                roomId: room.id,
                start: s,
                end: e,
                pseudonymId: ex.user.pseudonymId,
                planId: ex.planId,
                seriesNo: w,
              });
              (got ? booked : skipped).push(dayLabel(kstDate(s)));
              if (!got) missedWeeks.push({ start: s, end: e });
            }
            card.headline = `매주 ${booked.length}번 예약했어요`;
            card.fields.push({ name: '반복', value: `${booked.join(' · ')}${skipped.length ? ` · 이미 예약돼 있어 뺀 날: ${skipped.join(' · ')}` : ''}` });
            card.tail = `${card.tail} · 한 번씩 따로 취소해요`;
            // 뺀 주(11/25): 같은 시간에 비어 있는 다른 회의실 하나씩을 [그날 ○○ 잡기] 버튼으로 붙여요. 누르면 확인 시트로 한 번씩 잡아요(ADR-19 11/5 보강).
            card.actions.secondary.push(...(await this.missedWeekActions(ex.q, ex.user, p.query, missedWeeks, ex.now)));
          }
          return { status: 'done', card };
        }
        const { rooms, busy } = await this.load(ex.q, p.query.date);
        const alternatives = alternativeSlots({
          rooms,
          busy,
          query: p.query,
          start,
          end,
          now: ex.now,
          anchors: room ? [room] : [],
          floor: room?.floor ?? p.query.floor,
          home: ex.user.floor,
        });
        return {
          status: 'blocked',
          card: blockedCard(room, start, end, alternatives.length, ex.now),
          alternatives: this.slotCards(ex.user, alternatives, p.query, {
            checkedAt: ex.now,
            aiSummarized: false,
            alternative: true,
            text: '대안으로 예약',
            joint: p.joint,
          }),
        };
      },
      reSearch: async (p, user) =>
        (
          await this.cards(p.query, user, {
            headline: '같은 조건으로 다시 찾았어요',
            evidence: '처음 찾은 조건 · 칩을 고치면 다시 찾아요',
            aiSummarized: false,
            joint: p.joint,
          })
        ).cards,
    };
  }

  async myReservations(user: Owner): Promise<MyReservationsResponse> {
    const enabled = roomsWriteEnabled(this.ctx.ops.get());
    if (!enabled) return { enabled, items: [] };
    const rows = await myUpcoming(this.ctx.db, user.pseudonymId, this.ctx.now());
    const loans = await loanKindsByReservation(
      this.ctx.db,
      rows.map((r) => r.id),
    );
    const items = [];
    for (const r of rows) {
      items.push({
        id: r.id,
        roomName: r.roomName,
        floor: r.floor,
        start: kstIso(r.start),
        end: kstIso(r.end),
        when: whenText(r.start, r.end),
        cancel: cancelAction(r),
        invite: inviteAction(r),
        attendees: await this.invites.attendees(r.id),
        ...(r.start > this.ctx.now() ? remindOf(r, await this.invites.remindable(r.id)) : {}),
        icsPath: icsPath(r.id),
        loans: loans.get(r.id) ?? [],
        ...(await this.resizeOf(r)),
      });
    }
    return { enabled, items };
  }

  /**
   * 여러 팀 회의(ADR-28) 참석자가 다 정해졌으면 나 + 못 간다고 하지 않은 초대 수로 세요. 정원보다 많거나 절반이 안 되면
   * 같은 시간에 빈 회의실 중 맞는 곳(인원 이상, 작게 옮길 땐 지금보다 작은 곳, 작은 정원 먼저·내 층 가까운 곳 먼저)으로 옮기는 버튼을 붙여요.
   */
  private async resizeOf(r: ReservationRow): Promise<{ resize?: NonNullable<MyReservation['resize']> }> {
    const state = await this.joint.closedCount(r.id);
    if (state === null) return {};
    const room = await getRoom(this.ctx.db, r.roomId);
    if (!room) return {};
    const attendees = state;
    const bigger = attendees > room.capacity;
    if (!bigger && attendees * 2 >= room.capacity) return {};
    const { rooms, busy } = await this.load(this.ctx.db, kstDate(r.start));
    const target = rooms
      .filter((x) => x.id !== room.id && x.capacity >= attendees && (bigger || x.capacity < room.capacity) && isFree(busy, x.id, r.start, r.end))
      .sort((a, b) => a.capacity - b.capacity || floorGap(a, room) - floorGap(b, room) || a.id.localeCompare(b.id))[0];
    const line = bigger
      ? `참석자가 ${attendees}명이라 정원(${room.capacity}명)보다 많아요`
      : `참석자가 ${attendees}명이에요. 작은 회의실로 옮기면 이 회의실을 다른 팀이 쓸 수 있어요`;
    const text = bigger ? '더 큰 회의실로 옮기기' : '작은 회의실로 옮기기';
    const action: CardAction | null = target
      ? {
          type: 'fixed',
          text,
          method: 'POST',
          path: `/api/rooms/reservations/${r.id}/move`,
          body: { roomId: target.id },
          confirm: {
            title: '회의실을 옮길까요?',
            lines: [`${roomLine(room)} → ${roomLine(target)}(정원 ${target.capacity}명)`, whenText(r.start, r.end), '참석자에게 바뀐 회의실을 알려요'],
            confirmLabel: '옮기기',
            note: '[옮기기]를 누르는 순간 빈 회의실인지 다시 확인해요',
          },
        }
      : null;
    return { resize: { attendees, capacity: room.capacity, line: target ? line : `${line} · 지금 옮길 빈 회의실이 없어요`, action } };
  }

  /** 회의실 옮기기(고정 버튼, ADR-28). 내 예약만, 같은 시간 그대로 회의실만 바꿔요. 겹치면 DB 제약 전에 다시 확인해서 막아요. */
  async move(user: DeskUser, id: string, roomId: string): Promise<RoomCancelResponse> {
    if (!/^\d{1,18}$/.test(id) || !/^[a-z0-9-]{1,40}$/.test(roomId)) throw new DeskError('not-found', 404, '내 예약을 찾지 못했어요');
    let moved = false;
    const result = await this.ctx.fixed.run<RoomCancelResponse>(user, {
      module: 'rooms',
      action: 'move',
      idempotencyKey: `move:${id}:${roomId}`,
      enabled: roomsWriteEnabled,
      run: async (q, now) => {
        const mine = (await myUpcoming(q, user.pseudonymId, now)).find((x) => x.id === id);
        if (!mine) throw new DeskError('not-found', 404, '내 예약을 찾지 못했어요');
        const target = await getRoom(q, roomId);
        if (!target || target.id === mine.roomId) throw new DeskError('bad-request', 400, '옮길 회의실을 다시 골라 주세요');
        const busy = await busyBetween(q, mine.start, mine.end);
        if (!isFree(busy, target.id, mine.start, mine.end))
          throw new DeskError('conflict', 409, '그 회의실은 방금 다른 예약이 생겼어요. 내 예약에서 다시 확인해 주세요');
        await q.query('update room_reservations set room_id = $2 where id = $1 and pseudonym_id = $3', [id, target.id, user.pseudonymId]);
        const when = whenText(mine.start, mine.end);
        const { rows } = await q.query<{ p: string }>("select attendee_pseudonym as p from room_invites where reservation_id = $1 and response <> 'declined'", [
          id,
        ]);
        for (const r of rows)
          await this.ctx.notify.toUser(q, r.p, { module: 'rooms', title: `회의실이 바뀌었어요 · ${when} · ${roomLine(target)}`, page: 'rooms' });
        moved = true;
        const row: ReservationRow = { ...mine, roomId: target.id, roomName: target.name, floor: target.floor };
        return { status: 'done', card: confirmedCard(row, now) };
      },
    });
    // 그룹웨어 캘린더 일정이 있으면 장소를 고쳐요(트랜잭션이 끝난 뒤).
    if (moved) await this.invites.relocated(user, id);
    return result;
  }

  /** 취소(고정 버튼, 확인 시트 뒤). 내 예약만, 예약 표에서 이력 표로 옮겨요(ADR-06). */
  async cancel(user: DeskUser, id: string): Promise<RoomCancelResponse> {
    const invites = this.invites;
    let followUp: CancelFollowUp | null = null;
    const result = await this.ctx.fixed.run<RoomCancelResponse>(user, {
      module: 'rooms',
      action: 'cancel',
      idempotencyKey: id,
      enabled: roomsWriteEnabled,
      async run(q, now) {
        // 참석자에게 먼저 알리고(같은 트랜잭션), 예약을 옮기면 참석자 줄은 함께 지워져요(ADR-17).
        const notice = await invites.beforeCancel(q, id, user);
        // 회의에 붙여 빌린 장비는 예약과 함께 지워져요(ADR-19). 카드에 알리려고 먼저 읽어요.
        const loans = (await loanKindsByReservation(q, [id])).get(id) ?? [];
        const moved = await moveToHistory(q, id, user.pseudonymId, now);
        if (!moved) throw new DeskError('not-found', 404, '취소할 예약을 찾지 못했어요');
        followUp = notice;
        return { status: 'done', card: cancelledCard(moved, now, loans) };
      },
    });
    // 트랜잭션이 끝난 뒤 그룹웨어 캘린더·Slack으로 취소를 알려요. 실패해도 취소는 그대로예요.
    const pending = followUp as CancelFollowUp | null;
    if (pending) await invites.afterCancel(pending).catch(() => undefined);
    return result;
  }
}
