import { isCafeReorder, isCafeUsual } from '@one-line-desk/shared';
import { describe, expect, it } from 'vitest';
import { CAFE_MENU_FIXTURES } from './fixtures';
import type { MenuRow } from './repo';
import { pickUsual } from './usual';

// "늘 먹던 것" 고르기(12/8 사용자 결정, ADR-29 보강). 서버 안 계산만 봐요.
const MENU: MenuRow[] = CAFE_MENU_FIXTURES.map((m) => ({ ...m, soldOut: false, aliases: [] })) as MenuRow[];
const at = (iso: string) => Date.parse(iso);
const item = (menuId: string, qty: number, options: string[] = []) => ({ menuId, name: menuId, priceWon: 0, qty, options });

describe('[12/8] 말 가르기', () => {
  it('"늘·항상·평소"는 자주 시킨 것, "지난번·저번·아까"는 마지막 주문이에요', () => {
    for (const t of ['늘 먹던 걸로', '항상 마시던 거 하나', '평소처럼 하나', '맨날 시키던 걸로']) expect(isCafeUsual(t), t).toBe(true);
    for (const t of ['지난번처럼 하나', '저번이랑 똑같이', '아까 그거 다시 줘', '먹던 걸로'])
      expect([t, isCafeReorder(t), isCafeUsual(t)]).toEqual([t, true, false]);
    // 다른 기능 낱말이 있으면 다시 주문이 아니에요.
    expect(isCafeUsual('늘 먹던 걸로 탕비실 채워 줘')).toBe(false);
  });
});

describe('[12/8] pickUsual', () => {
  it('3잔이 안 되면 고르지 않아요', () => {
    expect(pickUsual([{ items: [item('latte', 2)], createdAt: at('2026-10-01T00:00:00Z') }], [], MENU)).toEqual({ kind: 'few' });
  });

  it('지우기 전 주문과 셈 표를 더해서 가장 많이 시킨 메뉴 한 잔이에요', () => {
    const live = [{ items: [item('americano', 2, ['아이스'])], createdAt: at('2026-10-20T00:00:00Z') }];
    const counts = [{ month: '2026-09', menuId: 'latte', options: ['핫'], cups: 3 }];
    expect(pickUsual(live, counts, MENU)).toEqual({ kind: 'line', line: { menuId: 'latte', qty: 1, options: ['핫'] }, dropped: false });
  });

  it('같은 수면 더 최근에 시킨 메뉴예요', () => {
    const counts = [
      { month: '2026-08', menuId: 'latte', options: [], cups: 2 },
      { month: '2026-09', menuId: 'americano', options: [], cups: 2 },
    ];
    expect(pickUsual([], counts, MENU)).toMatchObject({ kind: 'line', line: { menuId: 'americano' } });
  });

  it('옵션은 그 메뉴를 가장 최근에 시킨 옵션이에요(여름 아이스가 많아도 요즘 따뜻한 걸 마시면 따뜻한 것)', () => {
    const counts = [{ month: '2026-08', menuId: 'americano', options: ['아이스'], cups: 20 }];
    const live = [{ items: [item('americano', 1, ['핫'])], createdAt: at('2026-10-20T00:00:00Z') }];
    expect(pickUsual(live, counts, MENU)).toMatchObject({ kind: 'line', line: { menuId: 'americano', options: ['핫'] } });
  });

  it('지금 없는 옵션은 빼고 알려요. 메뉴가 없거나 품절이면 고르지 않아요', () => {
    const counts = [{ month: '2026-09', menuId: 'americano', options: ['없어진 옵션'], cups: 3 }];
    expect(pickUsual([], counts, MENU)).toEqual({ kind: 'line', line: { menuId: 'americano', qty: 1, options: [] }, dropped: true });
    const soldOut = MENU.map((m) => (m.id === 'americano' ? { ...m, soldOut: true } : m));
    expect(pickUsual([], counts, soldOut)).toEqual({ kind: 'gone' });
    expect(pickUsual([], [{ month: '2026-09', menuId: 'gone-menu', options: [], cups: 5 }], MENU)).toEqual({ kind: 'gone' });
  });
});
