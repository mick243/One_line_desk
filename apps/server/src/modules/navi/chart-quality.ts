import { type ChartQualityItem, kstDate } from '@one-line-desk/shared';
import type { ChartRow } from './chart-csv';
import { rankRows, topTied } from './service';
import { keywords } from './text';

// 분장표 품질 리포트(12/14, 고객 자료 넣기). 회사 엑셀을 넣기 전에 "직원이 물으면 엉뚱한 곳으로 가는 행"을 미리 찾아요.
// - 낱말 규칙과 담당 찾기 검색(rankRows)만 써요. AI·DB·저장은 없어요. 분장표 주인(미리 보기)과 운영자 명령(chart:check)만 봐요.
// - 행은 행 ID로 가리켜요. 사람 이름·연락처로 보이는 칸은 값을 되풀이하지 않고 어느 칸인지만 알려요(D9).
// - 고치지 않아요. 알려 주기만 하고, 사람이 파일을 고쳐 다시 올려요.

const SHOW_IDS = 6;
/** 개정일이 이보다 오래되면 "오래된 행"이에요. */
const STALE_DAYS = 365;

/** 전화번호·내선·메일·직함이 붙은 이름처럼 보이는 말(D9: 창구는 사람 말고 팀 창구로 적어요). */
const CONTACT_LIKE = [
  /0\d{1,2}[-.\s]?\d{3,4}[-.\s]?\d{4}/,
  /내선\s*\d{2,5}/,
  /[\w.+-]+@[\w-]+\.[\w.]+/,
  /[가-힣]{2,4}\s*(대리|과장|차장|부장|주임|사원|선임|책임|수석|매니저|팀장|님)(?![가-힣])/,
];
export const looksLikeContact = (value: string) => CONTACT_LIKE.some((r) => r.test(value));

const ids = (list: readonly string[]) => (list.length > SHOW_IDS ? `${list.slice(0, SHOW_IDS).join(' · ')} 외 ${list.length - SHOW_IDS}개` : list.join(' · '));
const norm = (s: string) => s.normalize('NFC').replace(/\s+/g, '').toLowerCase();

/** 분장표 행을 보고 고칠 곳을 알려요. 경고(warn)는 직원이 엉뚱한 답을 받는 것, 안내(info)는 더 좋게 할 수 있는 것이에요. */
export function chartQuality(rows: readonly ChartRow[], now: number): ChartQualityItem[] {
  const out: ChartQualityItem[] = [];

  // 1. 업무 이름이 같은 행: 직원이 물으면 둘 중 어디로 갈지 정하지 못해요.
  const byTask = new Map<string, string[]>();
  for (const r of rows) byTask.set(norm(r.task), [...(byTask.get(norm(r.task)) ?? []), r.id]);
  const sameTask = [...byTask.values()].filter((list) => list.length > 1);
  for (const list of sameTask)
    out.push({ kind: 'same-task', level: 'warn', rowIds: list, text: `업무 이름이 같은 행이 있어요(${ids(list)}). 하나로 합치거나 이름을 나눠 주세요` });

  // 2. 업무 이름으로 물어도 그 행 하나로 정해지지 않는 행(담당 찾기 검색으로 직접 재요).
  const stored = rows.map((r) => ({ ...r, revisedOn: r.revisedOn ?? '' }));
  const reported = new Set(sameTask.flat());
  for (const r of stored) {
    if (reported.has(r.id) || keywords(r.task).length === 0) continue;
    const top = topTied(rankRows(r.task, stored)).map((c) => c.row.id);
    if (top.length === 1 && top[0] === r.id) continue;
    const others = top.length ? top.filter((id) => id !== r.id) : [];
    const list = [r.id, ...others];
    list.forEach((id) => reported.add(id));
    out.push({
      kind: 'confusable',
      level: 'warn',
      rowIds: list,
      text: others.length
        ? `업무 이름으로 물으면 ${ids(list)} 가운데 하나로 정해지지 않아요. 업무 이름을 더 구체적으로 적어 주세요`
        : `${r.id}는 업무 이름으로 물어도 찾지 못해요. 업무 이름이나 다른 말을 더 적어 주세요`,
    });
  }

  // 3. 같은 다른 말이 담당 팀이 다른 행에 있어요: 그 말로 물으면 두 팀이 겨뤄요.
  const byAlias = new Map<string, { word: string; rows: ChartRow[] }>();
  for (const r of rows)
    for (const a of new Set(r.aliases.map(norm)))
      if (a) byAlias.set(a, { word: r.aliases.find((x) => norm(x) === a)!, rows: [...(byAlias.get(a)?.rows ?? []), r] });
  for (const { word, rows: list } of byAlias.values()) {
    if (new Set(list.map((r) => r.team)).size < 2) continue;
    const rowIds = list.map((r) => r.id);
    out.push({
      kind: 'alias-clash',
      level: 'warn',
      rowIds,
      text: `다른 말 '${word}'가 담당 팀이 다른 행(${ids(rowIds)})에 같이 있어요. 한 행에만 두거나 더 길게 적어 주세요`,
    });
  }

  // 4. 창구·지금 할 일 칸에 사람 이름·연락처로 보이는 말(값은 되풀이하지 않아요).
  const contact = rows.flatMap((r) => [
    ...(looksLikeContact(r.desk) ? [`${r.id}(창구)`] : []),
    ...(looksLikeContact(r.nextStep) ? [`${r.id}(지금 할 일)`] : []),
  ]);
  if (contact.length)
    out.push({
      kind: 'contact-like',
      level: 'warn',
      rowIds: [...new Set(contact.map((c) => c.split('(')[0]!))],
      text: `사람 이름이나 연락처로 보이는 말이 있어요: ${ids(contact)}. 직원 화면에 그대로 보여요. 사람 대신 팀 창구를 적어 주세요`,
    });

  // 5. 다른 말이 빈 행: 업무 이름과 다르게 물으면 못 찾아요.
  const noAlias = rows.filter((r) => r.aliases.length === 0).map((r) => r.id);
  if (noAlias.length)
    out.push({
      kind: 'no-alias',
      level: 'info',
      rowIds: noAlias,
      text: `다른 말이 빈 행 ${noAlias.length}개(${ids(noAlias)}). 직원이 실제로 쓰는 말을 적으면 더 잘 찾아요`,
    });

  // 6. 개정일이 1년 넘은 행.
  const cutoff = kstDate(now - STALE_DAYS * 86_400_000);
  const stale = rows.filter((r) => r.revisedOn && r.revisedOn < cutoff).map((r) => r.id);
  if (stale.length)
    out.push({
      kind: 'stale',
      level: 'info',
      rowIds: stale,
      text: `개정일이 1년 넘은 행 ${stale.length}개(${ids(stale)}). 지금도 맞는지 담당 팀에 확인해 주세요`,
    });

  // 7. 창구 링크가 빈 행: 카드에 [신청하러 가기]가 없어요.
  const noLink = rows.filter((r) => !r.deskUrl).map((r) => r.id);
  if (noLink.length)
    out.push({ kind: 'no-link', level: 'info', rowIds: noLink, text: `창구 링크가 빈 행 ${noLink.length}개(${ids(noLink)}). 카드에 바로 가는 링크가 없어요` });

  return out;
}
