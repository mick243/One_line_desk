import type { AppContext } from '../../context';
import type { DeskModule, PlanHandler } from '../../core/module';
import * as repo from './repo';
import { registerCafeRoutes } from './routes';
import { CafeDesk } from './service';

// F4 사내 카페 주문(11/6 사용자 결정, ADR-29, 출시 기본 끔). 모듈 종류는 cafeteria예요.
// 1묶음: 직원 주문(확인 시트 'cafeteria:order') → 카페 판(바리스타, 고정 버튼) → 건네기. 앞문 라우터·홈 채팅·MCP에는 아직 나오지 않아요.
// 2묶음: 매달 1일 청구·[입금 확인]·한 달 한도·미납 막기·청구 알림·보관 지우기·총무 정산(S9)·매출 합계 내려받기(billing.ts).
// 3묶음(11/6): [못 받았어요]·홈 채팅 주문·"이번 달 커피값" 카드(ctx.services.cafe로 홈에 줘요). 판 전용 세션은 공통 바닥(core/board-session.ts)이에요.
export function createCafeModule(ctx: AppContext): DeskModule {
  const desk = new CafeDesk(ctx);
  // 홈 채팅이 쓰는 읽기 기능(core/services.ts). 모두 읽기만 하고, 주문은 사람이 확인 시트에서 눌러야 들어가요.
  ctx.services.cafe = {
    menuWords: () => desk.menuWords(),
    orderCards: (user, text) => desk.orderCards(user, text),
    spendCard: (user) => desk.billing.spend(user),
  };
  // 퇴사로 끊기면 "늘 먹던 걸로" 셈(3달 보관)을 바로 지워요(12/8).
  (ctx.services.departed ??= []).push((pseudonymId) => repo.deleteUsualCountsOf(ctx.db, pseudonymId));
  // 총무 아침 요약(11/25): 처리 전 한도 요청·[못 받았어요] 수만 내놓아요.
  (ctx.services.facilitiesPending ??= []).push(
    { label: '카페 한도 요청', page: 'cafe-settle', count: async () => (await repo.facilitiesPending(ctx.db)).limitRequests },
    { label: '카페 못 받았어요', page: 'cafe-settle', count: async () => (await repo.facilitiesPending(ctx.db)).missed },
  );
  return {
    kind: 'cafeteria',
    planHandlers: [desk.orderHandler() as PlanHandler<unknown>],
    register(app) {
      registerCafeRoutes(app, ctx, desk);
    },
    seed: () => desk.seed(),
    // 서버의 한 시간 회차(app.ts runRetention)에서 청구서 발행·청구 알림·보관 지우기를 같이 해요(최대 한 시간 늦을 수 있어요).
    // 보관(ADR-21 예외, ADR-29 사용자 승인): 취소 주문 7일, [입금 확인] 7일 뒤 청구서·그 달 주문, 한도 요청 7일, 늘린 한도는 그 달까지.
    // "늘 먹던 걸로" 셈(cafe_usual_counts, 12/8 사용자 결정)은 3달·퇴사하면 바로.
    retention: () => desk.billing.run(),
  };
}
