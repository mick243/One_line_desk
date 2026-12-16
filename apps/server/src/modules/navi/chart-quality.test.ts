import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spreadsheetText } from '@one-line-desk/shared';
import { describe, expect, it } from 'vitest';
import { parseChartFile } from './chart-csv';
import { chartQuality, looksLikeContact } from './chart-quality';

// 분장표 품질 리포트(12/14, 고객 자료 넣기). 가상 회사 분장표는 실제 Excel로 만든 파일이에요(src/eval/fixtures/sample-customer).
// before는 일부러 문제를 넣었고, after는 품질 리포트대로 고친 파일이에요. 이름·주소는 모두 가상이에요.

const fixture = (name: string) => new Uint8Array(readFileSync(fileURLToPath(new URL(`../../eval/fixtures/sample-customer/${name}`, import.meta.url))));
const NOW = Date.parse('2026-12-14T09:00:00+09:00');
const chart = async (name: string) => parseChartFile(await spreadsheetText(fixture(name)));

describe('분장표 품질 리포트(12/14)', () => {
  it('실제 Excel 파일: 맨 위 제목 줄을 건너뛰고 회사 칸 이름을 우리 칸으로 읽고, 담당자 칸은 버려요', async () => {
    const { rows, headerNotes } = await chart('chart-before.xlsx');
    expect(rows).toHaveLength(14);
    expect(headerNotes[0]).toBe('맨 위 제목 줄 2개는 건너뛰고 그 아래 칸 이름 줄부터 읽었어요');
    expect(headerNotes).toContain("'업무 코드' 칸을 '행 ID'로 읽었어요");
    expect(headerNotes).toContain('정해진 칸 말고 다른 칸 1개는 읽지 않고 버렸어요');
    // 날짜 칸은 엑셀 날짜 값이에요. 다른 말은 쉼표로 나눠도 받아요.
    expect(rows.find((r) => r.id === 'HR-01')).toMatchObject({ revisedOn: '2026-10-01', aliases: ['재직증명', '증명서'], team: '인사팀' });
    expect(JSON.stringify(rows)).not.toContain('이서연');
  });

  it('일부러 넣은 문제를 모두 찾아요: 같은 업무 이름·담당 팀이 다른 같은 다른 말·연락처 같은 칸·빈 다른 말·오래된 행·빈 링크', async () => {
    const q = chartQuality((await chart('chart-before.xlsx')).rows, NOW);
    expect(q.map((x) => `${x.level}:${x.kind}:${x.rowIds.join(',')}`)).toEqual([
      'warn:same-task:GA-02,FIN-03',
      'warn:alias-clash:GA-02,FIN-02',
      'warn:contact-like:GA-01,GA-04',
      'info:no-alias:HR-02,GA-01,GA-03,FIN-01,FIN-03,IT-02,IT-03,SEC-01',
      'info:stale:HR-03',
      'info:no-link:HR-02,HR-03,GA-01,GA-02,GA-03,GA-04,FIN-02,FIN-03,IT-02,IT-03,SEC-01',
    ]);
    // 연락처로 보이는 값은 되풀이하지 않아요(D9). 어느 행·칸인지만 알려요.
    const text = JSON.stringify(q);
    for (const value of ['김민수', '1234', '010', '5678']) expect(text).not.toContain(value);
    expect(text).toContain('GA-01(창구)');
    expect(text).toContain('GA-04(지금 할 일)');
  });

  it('품질 리포트대로 고친 파일은 빈 링크 안내만 남아요', async () => {
    const q = chartQuality((await chart('chart-after.xlsx')).rows, NOW);
    expect(q.map((x) => x.kind)).toEqual(['no-link']);
  });

  it('업무 이름으로 물어도 그 행 하나로 정해지지 않는 행을 담당 찾기 검색으로 찾아요', () => {
    const row = (id: string, task: string, team: string) => ({
      id,
      task,
      team,
      desk: `${team} 창구`,
      deskUrl: 'https://example.test',
      nextStep: '신청해요',
      processingPeriod: null,
      aliases: ['다른 말'],
      revisedOn: '2026-12-01',
      ownerDepartment: team,
      onboardingWeek: null,
    });
    const q = chartQuality([row('GA-01', '주차 등록', '총무팀'), row('GA-02', '주차 등록 변경', '총무팀'), row('IT-01', '노트북 고장', 'IT팀')], NOW);
    expect(q.filter((x) => x.kind === 'confusable').map((x) => x.rowIds)).toEqual([['GA-01', 'GA-02']]);
  });

  it('연락처 모양: 휴대폰·내선·메일·직함 붙은 이름은 잡고, 팀 창구 이름은 잡지 않아요', () => {
    for (const v of ['010-1234-5678', '내선 1234', 'a.b@example.test', '가상 김민수 대리', '민수님']) expect(looksLikeContact(v)).toBe(true);
    for (const v of ['인사팀 창구', 'IT 헬프데스크', '1층 우편실', '총무팀장실 앞 접수대']) expect(looksLikeContact(v)).toBe(false);
  });
});
