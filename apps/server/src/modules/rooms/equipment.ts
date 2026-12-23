import {
  type Card,
  type CardAction,
  type Equipment,
  type FacilityStatus,
  kstDate,
  LOAN_KINDS,
  type LoanKind,
  type MyLoansResponse,
  type RoomCancelResponse,
} from '@one-line-desk/shared';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AppContext } from '../../context';
import { DeskError } from '../../core/errors';
import type { Queryable } from '../../core/db';
import type { ExecOutcome, PlanHandler } from '../../core/module';
import type { RentLink, RoomsEquipmentRead } from '../../core/services';
import type { DeskUser } from '../../core/user';
import { endLoanAction, loanBlockedCard, loanCard, loanEndedCard, roomEquipmentCard, stockCard, whenText, withSubject } from './cards';
import { DEMO_EQUIPMENT, DEMO_FACILITY_STATUS } from './fixtures/equipment';
import {
  countEquipment,
  endLoan,
  freeItems,
  getMyReservation,
  getRoom,
  insertEquipment,
  insertLoan,
  loanStock,
  myLoans,
  seedFacilityStatus,
  setFacilityStatus,
} from './repo';
import { KST_ISO, kstIso, MINUTE } from './search';
import { roomsWriteEnabled } from './service';

// 장비 대여·회의실 설비 상태(10/28, ADR-19).
// - 대여는 'rooms:rent' plan으로만 들어가요. 채팅 명령이면 자동 실행(허용 목록), 카드 [빌리기]면 확인 시트 한 번이에요.
// - 대여 취소·반납은 고정 버튼(확인 시트 뒤)이에요. 신청하면 바로 확정이고, 누가 빌렸는지는 다른 사람에게 보이지 않아요.
// - 회의실 설비 상태(점검 중)는 총무만 바꿔요.

type Owner = Pick<DeskUser, 'pseudonymId'>;

/** "지금 바로"는 10분 단위로 올린 시각이라 조금 지났을 수 있어요. 그만큼은 받아요. */
const LATE_START = 10 * MINUTE;

/** 'rooms:rent' plan 매개변수. 하루 안의 한 구간만이고, 회의에 붙이면 그 예약 ID가 들어가요. 자유 문장 칸은 없어요. */
const RentParamsSchema = z
  .strictObject({
    kind: z.enum(LOAN_KINDS),
    start: z.string().regex(KST_ISO),
    end: z.string().regex(KST_ISO),
    reservationId: z
      .string()
      .regex(/^[0-9]{1,18}$/)
      .optional(),
  })
  .refine(
    (p) => {
      const start = Date.parse(p.start);
      const end = Date.parse(p.end);
      return end > start && end - start <= 600 * MINUTE && kstDate(start) === kstDate(end - 1);
    },
    { message: '하루 안의 한 구간만 빌려요' },
  );
export type RentParams = z.infer<typeof RentParamsSchema>;

/**
 * MCP 장비 대여 링크(11/3 확인 링크 넓히기): 'rooms:rent-link' 토큰에는 장비 종류와 구간만 넣어요.
 * 이 처리기는 실행하지 않아요(열어 보기만). 링크를 열면 지금 다시 확인한 남은 수 카드가 새 'rooms:rent' 제안을 붙이고,
 * 빌리기는 그 카드의 [빌리기] → 확인 시트 [빌리기]뿐이에요. 자동 실행 허용 목록(ADR-19)에 넣지 않아요.
 */
const RentLinkSchema = z.strictObject({ kind: z.enum(LOAN_KINDS), start: z.string().regex(KST_ISO), end: z.string().regex(KST_ISO) });

const RENT_LINK_ONLY = () => new DeskError('bad-request', 400, '이 링크는 장비 대여 확인을 여는 링크예요. 앱에서 [빌리기]를 눌러 주세요');

export const rentLinkHandler: PlanHandler<RentLink> = {
  module: 'rooms',
  action: 'rent-link',
  schema: RentLinkSchema,
  enabled: () => false,
  async sheet() {
    throw RENT_LINK_ONLY();
  },
  async execute() {
    throw RENT_LINK_ONLY();
  },
};

export class RoomEquipment {
  constructor(private readonly ctx: AppContext) {}

  /** 비어 있을 때만 시연 장비를 넣어요. 설비 상태도 처음 한 번만이에요. */
  async seed(): Promise<void> {
    await this.ctx.db.tx(async (q) => {
      if ((await countEquipment(q)) === 0) await insertEquipment(q, DEMO_EQUIPMENT);
      await seedFacilityStatus(q, DEMO_FACILITY_STATUS);
    });
  }

  // ── 읽기 ───────────────────────────────────────────────

  /** 종류별 남은 수 카드. 종류 하나를 물었고 남아 있으면 [빌리기](확인 시트)를 붙여요. 아무것도 쓰지 않아요. */
  async stock(user: Owner, kinds: LoanKind[], from: number, to: number, o: { aiSummarized: boolean; reservationId?: string }): Promise<Card> {
    const now = this.ctx.now();
    const stock = await loanStock(this.ctx.db, from, to);
    const one = kinds.length === 1 ? stock.find((s) => s.kind === kinds[0]) : undefined;
    let primary: CardAction | undefined;
    if (one && one.free > 0 && roomsWriteEnabled(this.ctx.ops.get()) && to > now) {
      const params: RentParams = {
        kind: one.kind,
        start: kstIso(from),
        end: kstIso(to),
        ...(o.reservationId ? { reservationId: o.reservationId } : {}),
      };
      primary = { type: 'propose', text: '빌리기', oneTap: true, proposalToken: this.ctx.plans.propose(user, 'rooms', 'rent', RentParamsSchema.parse(params)) };
    }
    return stockCard(stock, from, to, { kinds, checkedAt: now, aiSummarized: o.aiSummarized, primary });
  }

  async myLoans(user: Owner): Promise<MyLoansResponse> {
    const enabled = roomsWriteEnabled(this.ctx.ops.get());
    if (!enabled) return { enabled, items: [] };
    const now = this.ctx.now();
    const rows = await myLoans(this.ctx.db, user.pseudonymId, now);
    return {
      enabled,
      items: rows.map((l) => ({
        id: l.id,
        kind: l.kind,
        itemName: l.itemName,
        home: l.home,
        start: kstIso(l.start),
        end: kstIso(l.end),
        when: whenText(l.start, l.end),
        roomName: l.roomName,
        endAction: endLoanAction(l, now),
      })),
    };
  }

  /** MCP 장비 대여 확인이 쓰는 읽기(11/3). 남은 수·전체 수만이고, 누가 빌렸는지는 없어요. */
  mcpRead(): RoomsEquipmentRead {
    return {
      stock: async (kind, from, to) => {
        const row = (await loanStock(this.ctx.db, from, to)).find((s) => s.kind === kind);
        return { free: row?.free ?? 0, total: row?.total ?? 0 };
      },
      proposeRentLink: (user, link) => this.ctx.plans.propose(user, 'rooms', 'rent-link', RentLinkSchema.parse(link)),
      linkCards: async (user, link) => [await this.stock(user, [link.kind], Date.parse(link.start), Date.parse(link.end), { aiSummarized: false })],
    };
  }

  /** 회의실 하나의 장비 카드 */
  async roomCard(roomId: string, aiSummarized: boolean): Promise<Card | null> {
    const room = await getRoom(this.ctx.db, roomId);
    return room ? roomEquipmentCard(room, aiSummarized) : null;
  }

  // ── 쓰기 ───────────────────────────────────────────────

  /**
   * 여러 단계 plan(ADR-32 초안, 12/21 임시): 확인된 회의실 예약 plan 안에서 장비 하나를 빌려요.
   * 장비마다 같은 트랜잭션에 'rooms:rent' 하위 plan(실행 중)을 만들어, "확인된 plan으로만 대여" DB 트리거를 그대로 지나요.
   * 하위 plan의 result_ref에 묶음 plan ID를 남겨요. 실행 로직은 [빌리기]와 같은 rentHandler예요.
   */
  async rentInPlan(q: Queryable, user: DeskUser, now: number, parentPlanId: string, p: RentParams): Promise<ExecOutcome> {
    const params = RentParamsSchema.parse(p);
    const planId = randomUUID();
    await q.query(
      "insert into plans (id, pseudonym_id, module, action, params, expires_at, state, result_ref) values ($1, $2, 'rooms', 'rent', $3, $4, 'executing', $5)",
      [planId, user.pseudonymId, JSON.stringify(params), new Date(now + MINUTE).toISOString(), parentPlanId],
    );
    const out = await this.rentHandler().execute(params, { q, user, planId, now });
    await q.query('update plans set state = $2, result = $3 where id = $1', [planId, out.status, JSON.stringify(out)]);
    return out;
  }

  /** 'rooms:rent' plan 처리기. 채팅 명령이면 자동 실행 허용 목록이에요(ADR-19). 실행은 plan 트랜잭션 q로만 해요. */
  rentHandler(): PlanHandler<RentParams> {
    return {
      module: 'rooms',
      action: 'rent',
      schema: RentParamsSchema,
      enabled: roomsWriteEnabled,
      autoAllowed: true,
      // 카드 버튼이 곧 확인(12/21 임시): 장비·시간이 카드에 다 보여요.
      oneTap: () => true,
      sheet: async (p) => ({
        title: '이 장비를 빌릴까요?',
        lines: [p.kind, whenText(Date.parse(p.start), Date.parse(p.end)), '신청하면 바로 확정이에요. 가져갈 곳은 확정 카드에 보여요.'],
        confirmLabel: '빌리기',
        note: '[빌리기]를 누르는 순간 남은 장비를 다시 확인해요',
      }),
      execute: async (p, ex) => {
        const start = Date.parse(p.start);
        const end = Date.parse(p.end);
        if (end <= ex.now || start < ex.now - LATE_START) {
          return { status: 'blocked', card: loanBlockedCard(p.kind, start, end, '이미 지난 시간이에요', ex.now) };
        }
        let roomName: string | null = null;
        if (p.reservationId) {
          // 회의에 붙여 빌릴 때는 내 예약이고 그 시간 안이어야 해요.
          const r = await getMyReservation(ex.q, p.reservationId, ex.user.pseudonymId, ex.now);
          if (!r || start < r.start || end > r.end)
            return { status: 'blocked', card: loanBlockedCard(p.kind, start, end, '그 회의 예약을 찾지 못했어요', ex.now) };
          roomName = r.roomName;
        }
        // 확정 = 재확인: 남은 장비를 다시 보고, 겹침 제약이 막으면 다음 장비를 봐요.
        for (const item of await freeItems(ex.q, p.kind, start, end)) {
          const id = await insertLoan(ex.q, {
            itemId: item.id,
            start,
            end,
            pseudonymId: ex.user.pseudonymId,
            planId: ex.planId,
            reservationId: p.reservationId ?? null,
          });
          if (id) {
            const row = { id, kind: p.kind, itemName: item.name, home: item.home, start, end, reservationId: p.reservationId ?? null, roomName };
            return { status: 'done', card: loanCard(row, ex.now) };
          }
        }
        return { status: 'blocked', card: loanBlockedCard(p.kind, start, end, `그 시간에 빌릴 수 있는 ${withSubject(p.kind)} 없어요`, ex.now) };
      },
      reSearch: async (p, user) => [
        await this.stock(user, [p.kind], Date.parse(p.start), Date.parse(p.end), { aiSummarized: false, reservationId: p.reservationId }),
      ],
    };
  }

  /** [대여 취소]·[반납](고정 버튼, 확인 시트 뒤). 내 대여만이에요. */
  async endLoan(user: DeskUser, id: string): Promise<RoomCancelResponse> {
    let how = 'done';
    return this.ctx.fixed.run<RoomCancelResponse>(user, {
      module: 'rooms',
      action: 'loan-end',
      idempotencyKey: id,
      enabled: roomsWriteEnabled,
      resultCode: () => how,
      async run(q, now) {
        const ended = await endLoan(q, id, user.pseudonymId, now);
        if (!ended) throw new DeskError('not-found', 404, '끝낼 대여를 찾지 못했어요');
        how = ended.how;
        return { status: 'done', card: loanEndedCard(ended.row, ended.how, now) };
      },
    });
  }

  /** 회의실 설비 상태 바꾸기(총무, 고정 버튼). 그 회의실에 있는 설비만 바꿔요. */
  async setFacility(user: DeskUser, roomId: string, facility: Equipment, status: FacilityStatus): Promise<{ status: 'done'; card: Card }> {
    return this.ctx.fixed.run(user, {
      module: 'rooms',
      action: 'facility-set',
      resultCode: () => status,
      async run(q, now) {
        const room = await getRoom(q, roomId);
        if (!room) throw new DeskError('not-found', 404, '없는 회의실이에요');
        if (![...room.equipment, ...room.repairs].includes(facility)) throw new DeskError('bad-request', 400, '그 회의실에 없는 설비예요');
        await setFacilityStatus(q, roomId, facility, status, now);
        const updated = await getRoom(q, roomId);
        return { status: 'done', card: roomEquipmentCard(updated!, false) };
      },
    });
  }
}
