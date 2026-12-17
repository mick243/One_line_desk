import { describe, expect, it } from 'vitest';
import { ProposalTokens } from './proposal-token';
import {
  bareHourNote,
  bareOvertimeHour,
  equipmentIn,
  extractItemName,
  extractItemNames,
  guessBareStart,
  parseDate,
  parseSlots,
  parseTime,
  repeatedSlots,
} from './slots';

const NOW = Date.parse('2026-10-26T09:00:00+09:00');

describe('슬롯 뽑기', () => {
  it.each([
    ['내일 오후 3시 반 6명', { date: '2026-10-27', start: '15:30', people: 6 }],
    ['10월 30일 오전 10시 2시간 4층', { date: '2026-10-30', start: '10:00', minutes: 120, floor: '4층' }],
    ['오늘 2시 화상회의랑 화이트보드 되는 방', { date: '2026-10-26', start: '14:00', equipment: ['화상회의', '화이트보드'] }],
    ['2시간 회의실 내일 오전 11시', { date: '2026-10-27', start: '11:00', minutes: 120 }],
  ])('%s', (text, expected) => {
    expect(parseSlots(text, NOW)).toMatchObject(expected);
  });

  // AI 접목 회의 QA 실측에서 규칙이 놓치거나 조용히 틀렸던 말(QA-6·12, R-1). NOW = 2026-10-26(월) 09:00
  it.each([
    ['낼 3시 4명 회의실', { date: '2026-10-27', start: '15:00', people: 4 }],
    ['내일 3시 4명 30분', { minutes: 30 }],
    ['내일 3시 4명 45분만', { minutes: 45 }],
    ['모레 오후 4시 6명 1시간 반', { date: '2026-10-28', start: '16:00', minutes: 90 }],
    ['내일 10시 1시간 30분 4명', { start: '10:00', minutes: 90 }],
    ['내일 3시 90분 회의 4명', { start: '15:00', minutes: 90 }],
    ['내일 3시 30분 회의 4명', { start: '15:30' }],
    ['내일 3시부터 5시까지 4명', { start: '15:00', minutes: 120 }],
    ['내일 15:00-16:30 4명', { start: '15:00', minutes: 90 }],
    ['내일 오후 2시에서 3시 반까지', { start: '14:00', minutes: 90 }],
    ['내일 11시부터 1시까지', { start: '11:00', minutes: 120 }],
    ['내일 오후 세시 네명', { start: '15:00', people: 4 }],
    ['다섯 명 두 시간 내일 10시', { people: 5, minutes: 120, start: '10:00' }],
    ['둘이서 내일 2시', { people: 2, start: '14:00' }],
    ['내일 아침 9시 반에 대여섯 명', { start: '09:30', people: 6 }],
    ['다음 달 30일 2시 4명', { date: '2026-11-30', start: '14:00' }],
    ['지금 바로 4명', { date: '2026-10-26', start: '09:00', people: 4 }],
    ['30분 뒤에 4명', { date: '2026-10-26', start: '09:30' }],
    ['내일 점심시간에 4명', { date: '2026-10-27', start: '12:00' }],
    ['내일 3시 4명 회의실, 프로젝터 말고 화이트보드 있는 곳', { equipment: ['화이트보드'] }],
    ['내일 3시 4명 4층 화면 없는 곳', { floor: '4층' }],
  ])('규칙 보강: %s', (text, expected) => {
    expect(parseSlots(text, NOW)).toMatchObject(expected);
  });

  it('조용히 틀리던 것: "7시"는 되묻고, "3층 말고"·"프로젝터 말고"는 그 조건을 넣지 않아요', () => {
    expect(parseSlots('내일 7시 4명 회의실', NOW).start).toBeUndefined();
    expect(parseSlots('내일 3시 4명 회의실 3층 말고 다른 층', NOW).floor).toBeUndefined();
    expect(parseSlots('내일 3시 4명 4층 화면 없는 곳', NOW).equipment).toBeUndefined();
    expect(parseSlots('내일 3시 4명 2시간 뒤에 끝나요', NOW).minutes).toBeUndefined();
  });

  // 2026-10-26은 월요일이에요. 한 주는 월요일에 시작해요.
  it.each([
    ['다음 주 화요일 10시 4명', '2026-11-03'],
    ['다음주 화요일', '2026-11-03'],
    ['담주 목욜', '2026-11-05'],
    ['이번 주 금요일 오후 2시', '2026-10-30'],
    ['이번주 금', '2026-10-30'],
    ['다다음 주 수요일', '2026-11-11'],
    ['지난주 월요일', '2026-10-19'],
    ['금요일 3시', '2026-10-30'],
    ['월요일 9시', '2026-10-26'],
    ['일요일', '2026-11-01'],
    ['이번 주말', '2026-10-31'],
    ['다음 주말', '2026-11-07'],
    ['3일 뒤 10시', '2026-10-29'],
    ['일주일 후', '2026-11-02'],
    ['2주 뒤', '2026-11-09'],
    ['11/3 15:30', '2026-11-03'],
    ['2026.11.04', '2026-11-04'],
    ['30일 2시', '2026-10-30'],
    ['5일 오전', '2026-11-05'],
    ['1월 5일', '2027-01-05'],
    ['글피', '2026-10-29'],
    ['모레 오후', '2026-10-28'],
    ['3일 동안 쓸 방', undefined],
    ['2월 30일', undefined],
    ['다음 주에 회의실', undefined],
    ['다음 달 30일', '2026-11-30'],
    ['이번 달 30일', '2026-10-30'],
    ['다다음 달 1일', '2026-12-01'],
    ['낼 오후', '2026-10-27'],
    // 요일 글자 뒤에 다른 한글이 오면 요일이 아니에요(10/29 회의 A1)
    ['다음 주 화상회의', undefined],
    ['이번 주 일정', undefined],
    ['다음 주 금 3시', '2026-11-06'],
  ])('날짜: %s → %s', (text, date) => {
    expect(parseDate(text, '2026-10-26')).toBe(date);
  });

  it.each([
    ['내일 3시 6명', []],
    ['내일 오후 3시부터 5시까지 6명', []],
    ['내일 15:00 회의 3시 6명', []],
    ['1시간 30분 회의 내일 3시 6명', []],
    ['내일 3시나 4시에 6명', ['시각']],
    ['내일 3시 6명이나 8명', ['인원']],
    ['6인용 회의실 내일 3시 4명', []],
    ['내일 10시 20분이나 11시에 4명이나 5명', ['시각', '인원']],
  ])('같은 칸 값 둘: %s → %s', (text, slots) => {
    expect(repeatedSlots(text)).toEqual(slots);
  });

  it.each([
    ['내일 15:30', '15:30'],
    ['저녁 7시', '19:00'],
    ['아침 8시 반', '08:30'],
    ['점심 1시', '13:00'],
    ['정오에', '12:00'],
    ['10시 20분', '10:20'],
    ['3시', '15:00'],
    ['2시간짜리', undefined],
    // 정규 근무(오전 11시~오후 6시)는 오전·오후 없이도 정해요: 11·12시는 그대로, 1~5시는 오후예요.
    ['11시', '11:00'],
    ['12시', '12:00'],
    ['5시', '17:00'],
    // 시간외 근무가 들어올 수 있는 6~8시는 아침인지 저녁인지 몰라서 되물어요(12/17).
    ['6시', undefined],
    ['6시 반', undefined],
    ['7시', undefined],
    ['8시', undefined],
    ['오전 6시', '06:00'],
    ['오전 7시', '07:00'],
    ['저녁 8시', '20:00'],
    ['18:00', '18:00'],
    ['07:30', '07:30'],
    ['세시', '15:00'],
    ['오후 두 시 반', '14:30'],
  ])('시각: %s → %s', (text, time) => {
    expect(parseTime(text)).toBe(time);
  });

  it.each([
    ['내일 7시 4명', { hour: 7, minute: 0 }],
    ['6시 반에 회의', { hour: 6, minute: 30 }],
    ['8시 10분', { hour: 8, minute: 10 }],
    ['내일 오전 7시', undefined],
    ['저녁 7시', undefined],
    ['19:00', undefined],
    ['내일 3시', undefined],
    ['내일 9시', undefined],
  ])('오전·오후 없는 6~8시 찾기: %s', (text, bare) => {
    expect(bareOvertimeHour(text)).toEqual(bare);
  });

  describe('6~8시 짐작(지금 시각 기준, 12/17)', () => {
    const at = (hhmm: string) => Date.parse(`2026-10-26T${hhmm}:00+09:00`);
    it.each([
      // [말, 지금, 날짜, 짐작한 시작, 다른 쪽]
      ['7시', '05:00', undefined, '07:00', '19:00'],
      ['7시', '09:00', undefined, '19:00', '07:00'],
      ['7시 반', '15:20', undefined, '19:30', '07:30'],
      ['6시', '15:20', undefined, '18:00', '06:00'],
      ['8시', '15:20', '2026-10-27', '20:00', '08:00'],
      // 둘 다 지났으면: 오늘은 저녁 쪽("이미 지난 시간"을 알려요), 다른 날은 다음 날 아침 쪽
      ['7시', '21:30', '2026-10-26', '19:00', '07:00'],
      ['7시', '21:30', '2026-10-27', '07:00', '19:00'],
    ])('%s (지금 %s, 날짜 %s) → %s', (text, clock, date, start, other) => {
      expect(guessBareStart(text, at(clock), date)).toMatchObject({ start, other });
    });

    it('오전·오후·24시간 시각이 있으면 짐작하지 않고, 알리는 말에는 두 후보와 지금 시각이 들어가요', () => {
      expect(guessBareStart('저녁 7시', at('09:00'))).toBeUndefined();
      expect(guessBareStart('19:00', at('09:00'))).toBeUndefined();
      expect(guessBareStart('내일 3시', at('09:00'))).toBeUndefined();
      const guess = guessBareStart('내일 7시 4명', at('15:20'), '2026-10-27')!;
      expect(bareHourNote(guess, at('15:20'))).toBe(
        '‘7시’는 07:00인지 19:00인지 알 수 없어요. 지금 시각 15:20 기준으로 19:00 쪽을 찾았어요. 07:00 쪽이면 "07:00"처럼 말해 주세요',
      );
    });
  });

  it.each([
    ['제로콜라 또 넣어 주세요', '제로콜라'],
    ['탕비실에 녹차 티백 좀 채워 주세요', '녹차 티백'],
    ['코카콜라 제로 355 요청', '코카콜라 제로 355'],
    ['010-1234-5678 로 연락주시면 컵라면', '컵라면'],
    ['컵라면 요청이요 kim@example.com 으로 연락 주세요', '컵라면'],
    ['[이메일] 로 연락 부탁해요 녹차 티백', '녹차 티백'],
  ])('%s → %s', (text, item) => {
    expect(extractItemName(text)).toBe(item);
  });
});

describe('[후보 2] 요청 쓰기 칸 한 줄에서 품목 나누기(낱말 규칙)', () => {
  it.each([
    ['제로콜라랑 컵라면 넣어 주세요', ['제로콜라', '컵라면']],
    ['컵라면이랑 녹차 티백 채워 주세요', ['컵라면', '녹차 티백']],
    ['커피믹스하고 종이컵 요청', ['커피믹스', '종이컵']],
    ['과자와 음료수 넣어 주세요', ['과자', '음료수']],
    ['와플과 우유 사다 주세요', ['와플', '우유']],
    ['바나나, 생수, 원두 채워 주세요', ['바나나', '생수', '원두']],
    ['녹차 및 보리차 넣어 주세요', ['녹차', '보리차']],
    ['제로콜라 두 개랑 컵라면', ['제로콜라 두 개', '컵라면']],
    ['오이랑 당근', ['오이', '당근']],
    ['사과랑 배 넣어 주세요', ['사과', '배']],
    ['호랑이랑 컵라면', ['호랑이', '컵라면']],
    ['호랑이 젤리랑 말랑카우 넣어 주세요', ['호랑이 젤리', '말랑카우']],
  ])('나눠요: %s → %j', (text, items) => {
    expect(extractItemNames(text)).toEqual(items);
  });

  it.each([
    ['호랑이 젤리 넣어 주세요', ['호랑이 젤리']],
    ['말랑카우 채워 주세요', ['말랑카우']],
    ['과자 넣어 주세요', ['과자']],
    ['와플 요청', ['와플']],
    ['사과 주스 넣어 주세요', ['사과 주스']],
    ['꿀약과 두 상자', ['꿀약과 두 상자']],
    ['약과 두 상자', ['약과 두 상자']],
    ['노랑 형광펜', ['노랑 형광펜']],
    ['꽃게랑 과자', ['꽃게랑 과자']],
    ['제로콜라랑컵라면', ['제로콜라랑컵라면']],
    ['코카콜라 제로 1,500ml', ['코카콜라 제로 1,500ml']],
    ['제로콜라 또 넣어 주세요', ['제로콜라']],
  ])('쪼개지면 안 되는 이름: %s → %j', (text, items) => {
    expect(extractItemNames(text)).toEqual(items);
  });

  it('4개 이상이면 앞의 3개까지만, 같은 이름은 한 번만이에요', () => {
    expect(extractItemNames('바나나, 생수, 원두, 종이컵, 녹차')).toEqual(['바나나', '생수', '원두']);
    expect(extractItemNames('생수랑 생수랑 원두')).toEqual(['생수', '원두']);
    expect(extractItemNames('채워 주세요')).toEqual([]);
  });

  it('연락처는 나누기 전에 빼요', () => {
    expect(extractItemNames('010-1234-5678 로 연락주시면 컵라면하고 생수')).toEqual(['컵라면', '생수']);
  });
});

describe('제안 토큰(M3)', () => {
  let clock = NOW;
  const tokens = new ProposalTokens(
    'secret',
    () => clock,
    () => 60_000,
  );

  it('주인·봉인·만료를 검사해요', () => {
    const token = tokens.sign('p_me', 'rooms', 'reserve', { roomId: 'r1' });
    expect(tokens.verify(token, 'p_me')).toMatchObject({ ok: true, payload: { m: 'rooms', a: 'reserve', p: { roomId: 'r1' } } });
    expect(tokens.verify(token, 'p_other')).toMatchObject({ ok: false, reason: 'owner' });
    expect(tokens.verify(`${token}x`, 'p_me')).toMatchObject({ ok: false, reason: 'bad' });
    // 한 글자만 바꿔도 열리지 않아요.
    const flipped = token.slice(0, 20) + (token[20] === 'A' ? 'B' : 'A') + token.slice(21);
    expect(tokens.verify(flipped, 'p_me')).toMatchObject({ ok: false, reason: 'bad' });
    // 다른 서버 비밀로 봉인한 토큰도, 예전 서명 모양(base64.서명)도 받지 않아요.
    const otherServer = new ProposalTokens(
      'other-secret',
      () => clock,
      () => 60_000,
    ).sign('p_me', 'rooms', 'reserve', { roomId: 'r1' });
    expect(tokens.verify(otherServer, 'p_me')).toMatchObject({ ok: false, reason: 'bad' });
    const oldStyle = `${Buffer.from(JSON.stringify({ jti: 'x', u: 'p_me', m: 'rooms', a: 'reserve', p: {}, exp: clock + 1000 })).toString('base64url')}.sig`;
    expect(tokens.verify(oldStyle, 'p_me')).toMatchObject({ ok: false, reason: 'bad' });
    clock += 61_000;
    expect(tokens.verify(token, 'p_me')).toMatchObject({ ok: false, reason: 'expired', payload: { p: { roomId: 'r1' } } });
  });

  it('[B11] 링크에 실리는 토큰을 풀어도 가명 ID·방·조건이 보이지 않아요(REVIEW L3)', () => {
    const token = tokens.sign('p_secret_person', 'rooms', 'reserve', { roomId: 'room-5A', date: '2026-11-03', start: '15:00' });
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    const decoded = Buffer.from(token, 'base64url').toString('latin1');
    for (const plain of ['p_secret_person', 'room-5A', '2026-11-03', 'reserve', 'rooms']) expect(decoded).not.toContain(plain);
  });
});

describe('모델이 글자로 보낸 설비 이름 맞추기(11/5)', () => {
  it('비슷한 말은 목록 값으로, 목록에 없는 말은 버려요', () => {
    expect(equipmentIn(['모니터', '줌', '레이저 포인터'])).toEqual(['화면', '화상회의']);
    expect(equipmentIn(['화면', '화상회의', '화이트보드'])).toEqual(['화면', '화상회의', '화이트보드']);
    expect(equipmentIn([])).toEqual([]);
  });
});
