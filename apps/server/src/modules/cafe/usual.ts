import type { CafeOrderLineInput } from '@one-line-desk/shared';
import type { MenuRow, OrderItem, UsualCount } from './repo';

/** 3달 동안 이보다 적게 시켰으면 "늘 먹던 것"을 정하지 않고 마지막 주문으로 채워요(12/8). */
export const USUAL_MIN_CUPS = 3;

/** 'YYYY-MM' 달의 첫날 0시(UTC). 셈 표는 달만 있어서, 같은 메뉴가 같은 수면 더 최근 달이 이겨요. */
const monthMs = (month: string) => Date.parse(`${month}-01T00:00:00Z`);
const keyOf = (options: string[]) => [...options].sort().join('·');

export type UsualPick =
  /** 3달 동안 USUAL_MIN_CUPS잔이 안 돼요(마지막 주문으로 채워요) */
  | { kind: 'few' }
  /** 가장 많이 시킨 메뉴가 지금 없거나 품절이에요 */
  | { kind: 'gone' }
  | { kind: 'line'; line: CafeOrderLineInput; dropped: boolean };

/**
 * "늘 먹던 것"(12/8 사용자 결정, ADR-29 보강): 최근 3달 동안 가장 많이 시킨 메뉴 한 잔.
 * - 잔 수는 지우기 전 주문(live)과 셈 표(counts)를 더해요. 같은 주문이 둘에 함께 있는 일은 없어요(지울 때 옮겨 가요).
 * - 같은 수면 더 최근에 시킨 메뉴예요.
 * - 옵션은 그 메뉴를 가장 최근에 시킨 옵션이에요(계절 따라 아이스·따뜻한 것이 바뀌는 걸 따라가요). 지금 없는 옵션은 빼요.
 * - 지금 메뉴에서 없어졌거나 품절이면 고르지 않아요(gone). 다른 메뉴로 바꿔 주지 않아요.
 */
export function pickUsual(live: { items: OrderItem[]; createdAt: number }[], counts: UsualCount[], menu: MenuRow[]): UsualPick {
  const cups = new Map<string, number>();
  const latest = new Map<string, { at: number; options: Map<string, { at: number; cups: number; options: string[] }> }>();
  const add = (menuId: string, options: string[], n: number, at: number) => {
    cups.set(menuId, (cups.get(menuId) ?? 0) + n);
    const m = latest.get(menuId) ?? { at, options: new Map() };
    m.at = Math.max(m.at, at);
    const k = keyOf(options);
    const o = m.options.get(k) ?? { at, cups: 0, options };
    o.at = Math.max(o.at, at);
    o.cups += n;
    m.options.set(k, o);
    latest.set(menuId, m);
  };
  for (const o of live) for (const i of o.items) add(i.menuId, i.options, i.qty, o.createdAt);
  for (const c of counts) add(c.menuId, c.options, c.cups, monthMs(c.month));

  const total = [...cups.values()].reduce((a, b) => a + b, 0);
  if (total < USUAL_MIN_CUPS) return { kind: 'few' };

  const [menuId] = [...cups.entries()].sort((a, b) => b[1] - a[1] || latest.get(b[0])!.at - latest.get(a[0])!.at)[0]!;
  const now = menu.find((m) => m.id === menuId);
  if (!now || now.soldOut) return { kind: 'gone' };
  // 가장 최근 옵션. 같은 때(같은 달 셈)면 더 많이 시킨 옵션이에요.
  const best = [...latest.get(menuId)!.options.values()].sort((a, b) => b.at - a.at || b.cups - a.cups)[0]!;
  const options = best.options.filter((o) => now.options.includes(o));
  return { kind: 'line', line: { menuId, qty: 1, options }, dropped: options.length < best.options.length };
}
