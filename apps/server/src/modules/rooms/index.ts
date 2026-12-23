import { recordCutoff } from '@one-line-desk/shared';
import type { AppContext } from '../../context';
import type { DeskModule, PlanHandler } from '../../core/module';
import { bareHourNote, guessBareStart } from '../../core/slots';
import { RoomChat } from './chat';
import { RoomEquipment, rentLinkHandler } from './equipment';
import { MockRoomLedger } from './ledger-adapter';
import * as repo from './repo';
import { registerRoomRoutes } from './routes';
import { JOINT_MEETING_HEADLINE, jointHeadline, RoomDesk, slotsToQuery, teamSizeHeadline } from './service';

// F2 회의실 찾고 확인 예약(ADR-03·05·06·14).
// - 찾기(/ask, 조건 칩 다시 찾기, 앱 확인 링크)는 읽기만 하고 제안 토큰만 붙여요.
// - 예약은 'rooms:reserve' plan(확인 시트 한 번), 취소는 고정 버튼(확인 시트 뒤)뿐이에요.
// - MCP는 ctx.services.rooms로 빈 회의실 후보와 제안 토큰만 받아요.
// - 회의실 채팅(ADR-19): 시킨 예약·장비 대여는 자동 실행 허용 목록(PlanService.auto), 대여 취소·반납은 고정 버튼이에요.
export function createRoomsModule(ctx: AppContext): DeskModule {
  const ledger = new MockRoomLedger();
  const desk = new RoomDesk(ctx, ledger);
  const equipment = new RoomEquipment(ctx);
  // 여러 단계 plan(ADR-32 초안): 회의실 예약 plan 안에서 장비를 같이 빌려요.
  desk.bundleRent = (q, user, now, parentPlanId, p) => equipment.rentInPlan(q, user, now, parentPlanId, p);
  const chat = new RoomChat(ctx, desk, equipment);

  ctx.services.rooms = {
    findFree: (query) => desk.findFree(query),
    proposeReservation: (user, candidate) => desk.proposeReservation(user, candidate),
    myReservations: (user) => desk.myReservations(user),
    equipment: equipment.mcpRead(),
    // 홈 "나에게 해당하는 일"(ADR-27): 내 대여·초대받은 회의 읽기만
    home: { myLoans: (user) => equipment.myLoans(user), invited: (user) => desk.invites.invited(user), jointRequests: (user) => desk.joint.mine(user) },
    // 홈 "같은 팀 일정"(11/3): 같은 부서 사람의 회의 시간·회의실 이름만. 제목·참석자·부른 사람은 없어요(ADR-06 같은 팀 예외).
    team: { meetingsOf: (pseudonymIds, from, to) => repo.teamMeetings(ctx.db, pseudonymIds, from, to) },
    // 홈 답 안의 회의실 현황(11/11 QA E1): 채팅 현황 카드와 같고 읽기만이에요.
    overview: (user, text) => chat.homeOverview(user, text),
  };

  return {
    kind: 'rooms',
    async ask({ text, slots, aiParsed, user }) {
      // 오전·오후 없이 6~8시라고만 하면 지금 시각으로 짐작해 찾고, 머리글로 알려요. 칩을 고치면 다시 찾고, 예약은 [이 회의실로 예약]의 확인 시트에서 해요.
      const now = ctx.now();
      const guess = slots.start ? undefined : guessBareStart(text, now, slots.date);
      const { query, team, joint, teams } = await desk.withTeamSize(
        slotsToQuery(guess ? { ...slots, start: guess.start } : slots, ctx.ops.get().values.defaultMeetingMinutes),
        user,
        text,
      );
      const { cards, found } = await desk.cards(query, user, {
        headline: guess
          ? bareHourNote(guess, now)
          : team
            ? teamSizeHeadline(team)
            : teams
              ? jointHeadline(teams)
              : joint
                ? JOINT_MEETING_HEADLINE
                : '이 조건으로 찾았어요',
        ...(teams ? { joint: teams } : {}),
        evidence: '내가 쓴 문장에서 뽑은 조건 · 칩을 고치면 다시 찾아요',
        aiSummarized: aiParsed,
        wrong: true,
      });
      return { cards, found };
    },
    // 'rooms:rent-link'은 MCP 장비 대여 링크 토큰이에요(열어 보기만, 실행 없음).
    planHandlers: [desk.reserveHandler() as PlanHandler<unknown>, equipment.rentHandler() as PlanHandler<unknown>, rentLinkHandler as PlanHandler<unknown>],
    register(app) {
      registerRoomRoutes(app, ctx, desk, equipment, chat);
    },
    async seed() {
      await desk.seed();
      await equipment.seed();
    },
    adapters: () => [ledger.capabilities],
    // 보관 기간(7일, 10/28): 끝난 예약·대여, 취소 이력
    // 여러 팀 회의 고르기 요청(ADR-28): 시간이 지난 요청은 닫고 알리고, 회의가 끝나고 7일 지난 요청은 예약과 함께 지워요(11/11 QA S1).
    // 회의 시작 10분 전 알림(11/25): 예약한 사람과 참석한다고 한 사람에게 한 번씩만 가요.
    minute: () => desk.invites.startSoon(),
    retention: async () => {
      await repo.purgeRecords(ctx.db, recordCutoff(ctx.now()));
      await desk.joint.sweep(ctx.now());
    },
  };
}
