import type { Card, CardAction } from '../cards';
import type { ReservationAttendee } from './invites';
import type { ReadNote } from './read-note';
import { EQUIPMENT, type Equipment } from './slots';

/** 빈 회의실 찾기 조건. MCP rooms_find_free 입력과 같아요(ADR-14). */
export interface RoomQuery {
  date: string;
  start: string;
  minutes: number;
  people: number;
  equipment: Equipment[];
  floor?: string;
}

/** 화면용 회의실 후보. 예약자·회의 제목 칸은 타입에 아예 없어요(ADR-06). */
export interface RoomCandidate {
  roomId: string;
  roomName: string;
  floor: string;
  /** ISO 시각(+09:00) */
  start: string;
  end: string;
  matched: string[];
  /** 정원·장비·설비(장부 값). 회의실을 고를 근거예요(10/26 MCP 베타 시험). */
  capacity: number;
  equipment: Equipment[];
  facilities: string[];
}

/** 후보가 하나도 없을 때 까닭. 지난 시간 · 형식 · 정원 넘음 · 장비 없음 · 그 층에 없음 · 모두 예약됨 */
type RoomEmptyCode = 'past' | 'bad-time' | 'too-many-people' | 'no-equipment' | 'no-floor' | 'all-booked';

export interface RoomSearchResult {
  /** 현황 조회 시각(ISO). 화면에 "현황 HH:MM 기준"으로 보여 줘요(D6). */
  checkedAt: string;
  mock: boolean;
  /** 최대 3개 */
  candidates: RoomCandidate[];
  /** 후보가 없을 때 가까운 시간 대안 최대 2개(R5) */
  alternatives: RoomCandidate[];
  /** 후보가 없을 때만: 왜 없는지 한 줄(MCP가 사람에게 그대로 설명해요) */
  emptyReason?: { code: RoomEmptyCode; message: string };
}

/** POST /api/rooms/recheck 본문(M3 앱 확인 링크). 링크를 연 것만으로는 아무것도 쓰지 않아요. */
export interface RoomRecheckRequest {
  proposalToken: string;
}

/** POST /api/rooms/search · /api/rooms/recheck 응답. 첫 카드는 조건 칩 카드예요. */
export interface RoomCardsResponse {
  /** 현황 조회 시각(ISO) */
  checkedAt: string;
  cards: Card[];
}

/** S1·S6 "내 예약" 한 줄. 내 예약만 와요. */
export interface MyReservation {
  id: string;
  roomName: string;
  floor: string;
  /** ISO 시각(+09:00) */
  start: string;
  end: string;
  /** "10월 27일(화) 15:00~16:00" */
  when: string;
  /** [취소]. 확인 시트를 먼저 띄우는 고정 버튼이에요(ADR-03). */
  cancel: CardAction;
  /** [참석자 초대](ADR-17). 고르기 양식은 화면이 띄워요. */
  invite: CardAction;
  /** 부른 사람과 답 */
  attendees: ReservationAttendee[];
  /** [답 안 한 n명에게 다시 알리기](11/25 고정 버튼). 다시 알릴 사람이 없거나 회의가 시작했으면 없어요. */
  remind?: CardAction;
  /** 캘린더 파일 받기 주소 */
  icsPath: string;
  /** 이 회의에 붙여 빌린 장비 종류(ADR-19). 회의를 취소하면 함께 취소돼요. */
  loans: string[];
  /**
   * 여러 팀 회의 참석자가 다 정해졌는데 정원보다 많거나 절반이 안 될 때(ADR-28). action은 [작은 회의실로 옮기기]·[더 큰 회의실로 옮기기]
   * 고정 버튼(확인 한 번)이고, 옮길 빈 회의실이 없으면 null이에요.
   */
  resize?: { attendees: number; capacity: number; line: string; action: CardAction | null };
}

/** GET /api/rooms/my-reservations. enabled가 거짓이면(회의실 끔·링크만·쓰기 끔) 내 예약 칸을 숨겨요(R4). */
export interface MyReservationsResponse {
  enabled: boolean;
  items: MyReservation[];
}

/** DELETE /api/rooms/reservations/:id 응답. 확정 카드가 "취소됨"으로 바뀌어요. */
export interface RoomCancelResponse {
  status: 'done';
  card: Card;
}

// 조건 칩 카드(S2 "조건 칩 줄"). 서버가 칸에 값을 넣고, 웹이 칩으로 그려 고치게 해요.
export const ROOM_CONDITIONS_VARIANT = 'rooms-conditions';
/** 대화의 회의실 현황 카드: 회의실마다 누를 수 있는 한 줄(10/30 QA·디자인 회의) */
export const ROOM_OVERVIEW_VARIANT = 'rooms-overview';
const ROOM_CONDITION_MISSING = '알려 주세요';
const ANY_EQUIPMENT = '없어도 돼요';
const ANY_FLOOR = '상관없어요';
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

/** 조건을 카드 칸으로 바꿔요. 빠진 값은 "알려 주세요"예요. */
export function roomConditionFields(query: Partial<RoomQuery>): { name: string; value: string }[] {
  const day = query.date ? WEEKDAYS.at(new Date(`${query.date}T00:00:00Z`).getUTCDay()) : undefined;
  return [
    { name: '날짜', value: query.date ? `${query.date}(${day ?? ''})` : ROOM_CONDITION_MISSING },
    { name: '시작', value: query.start ?? ROOM_CONDITION_MISSING },
    { name: '길이', value: query.minutes ? `${query.minutes}분` : ROOM_CONDITION_MISSING },
    { name: '인원', value: query.people ? `${query.people}명` : ROOM_CONDITION_MISSING },
    { name: '장비', value: query.equipment?.length ? query.equipment.join(', ') : ANY_EQUIPMENT },
    { name: '층', value: query.floor ?? ANY_FLOOR },
  ];
}

/** 조건 칩 카드의 칸을 다시 조건으로 읽어요. 알아볼 수 없는 값은 빠진 값으로 봐요. */
export function parseRoomConditionFields(fields: { name: string; value: string }[]): Partial<RoomQuery> {
  const get = (name: string) => fields.find((f) => f.name === name)?.value ?? '';
  const query: Partial<RoomQuery> = {};
  const date = get('날짜').match(/^(\d{4}-\d{2}-\d{2})/);
  if (date) query.date = date[1]!;
  const start = get('시작').match(/^(\d{2}:\d{2})$/);
  if (start) query.start = start[1]!;
  const minutes = get('길이').match(/^(\d+)분$/);
  if (minutes) query.minutes = Number(minutes[1]);
  const people = get('인원').match(/^(\d+)명$/);
  if (people) query.people = Number(people[1]);
  query.equipment = EQUIPMENT.filter((e) =>
    get('장비')
      .split(',')
      .map((s) => s.trim())
      .includes(e),
  );
  const floor = get('층').match(/^(\d{1,2}층)$/);
  if (floor) query.floor = floor[1]!;
  return query;
}

// ── 회의실 둘러보기(10/26): 회의실 카드 목록 → 회의실 자세히(설비·지금 상태·하루 일정·이 시간 예약) ──

/** 회의실 한 칸. 예약자·회의 제목 칸은 타입에 아예 없어요(ADR-06). */
interface RoomInfo {
  id: string;
  name: string;
  floor: string;
  /** 정원(명) */
  capacity: number;
  /** 찾기 조건으로 쓰는 장비(정해진 목록) */
  equipment: Equipment[];
  /** 회의실에 있는 설비 설명(빔프로젝터·화상회의 카메라 등). 장부가 주는 글이에요. */
  facilities: string[];
  /** 회의실 사진 주소. 시연에서는 그림이에요. 없으면 null이에요. */
  photoUrl: string | null;
}

/** 고른 날의 회의실 상태. 오늘이면 지금 시각 기준이에요. 누가 잡았는지는 없어요. */
export type RoomStatus =
  | { kind: 'free-now'; /** 오늘 다음 예약 시작(HH:MM). 없으면 null */ nextBusyAt: string | null }
  | { kind: 'busy-now'; /** 이어진 예약이 끝나 비는 시각(HH:MM, 자정이면 24:00) */ freeAt: string }
  | { kind: 'day'; /** 그날 예약 수 */ bookings: number };

export interface RoomListItem extends RoomInfo {
  status: RoomStatus;
  /** 점검 중인 설비(ADR-19). equipment에는 쓸 수 있는 설비만 남아요. */
  repairs: Equipment[];
}

/** 회의실 상태 한 줄. 대화 현황 카드와 그림 카드가 같은 글을 써요(10/30 QA·디자인 회의). 시각은 서버가 준 한국 시각(HH:MM)이에요. */
export function roomStatusText(status: RoomStatus): string {
  if (status.kind === 'busy-now') return `사용 중 · ${status.freeAt}부터 비어요`;
  if (status.kind === 'free-now') return status.nextBusyAt ? `지금 비어 있어요 · ${status.nextBusyAt}부터 예약` : '지금 비어 있어요 · 오늘 남은 예약 없음';
  return status.bookings ? `예약 ${status.bookings}건` : '예약 없음';
}

/** 대화 현황 카드의 회의실 한 줄(10/30 QA·디자인 회의). 누르면 회의실 자세히가 열려요. 누가 잡았는지는 없어요(ADR-06). */
export interface RoomOverviewRow {
  id: string;
  name: string;
  floor: string;
  capacity: number;
  status: RoomStatus;
  /** 점검 중인 설비가 있는지 */
  repairs: boolean;
  /** 묻는 사람의 층인지 */
  mine: boolean;
}

/** [그림으로 모든 회의실 보기]가 펼칠 조건. 물은 날짜·조건 그대로예요. */
export interface RoomShowQuery {
  date: string;
  /** 오늘이면 지금 빈 회의실, 다른 날이면 그날 예약 없는 회의실 */
  onlyFree: boolean;
  floor?: string;
  roomId?: string;
}

export interface RoomOverview {
  /** 물은 날짜와 서버의 오늘(YYYY-MM-DD) */
  date: string;
  today: string;
  rows: RoomOverviewRow[];
  show: RoomShowQuery;
  /** 홈 답 안에서처럼 줄을 눌러 자세히(예약)로 가지 않는 현황(11/11 QA E1). 카드의 주 버튼이 회의실 탭으로 옮겨요. */
  readOnly?: boolean;
}

/** GET /api/rooms?date=YYYY-MM-DD. 회의실이 "링크만"이면 회의실 대신 그룹웨어 링크만 와요(R4). */
export interface RoomListResponse {
  /** 현황 조회 시각(ISO) */
  checkedAt: string;
  date: string;
  mock: boolean;
  linkOnly: boolean;
  link?: string;
  rooms: RoomListItem[];
}

/** 하루 일정 한 칸. 남의 예약은 "예약됨"으로만 보여요. 취소는 내 예약에만 붙어요. */
interface RoomDayBlock {
  /** HH:MM */
  start: string;
  /** HH:MM(자정이면 24:00) */
  end: string;
  mine: boolean;
  cancel?: CardAction;
}

/** GET /api/rooms/:id/day?date=YYYY-MM-DD */
export interface RoomDayResponse {
  checkedAt: string;
  date: string;
  /** 예약할 수 있는 시간대(HH:MM) */
  open: string;
  close: string;
  room: RoomListItem;
  blocks: RoomDayBlock[];
}

/** POST /api/rooms/:id/slot 본문. 그 회의실 그 시간이 비면 [이 시간으로 예약] 카드, 차 있으면 같은 회의실 가까운 시간 대안이에요. 아무것도 쓰지 않아요. */
export interface RoomSlotRequest {
  date: string;
  start: string;
  minutes: number;
}

// ── 회의실 채팅·장비 대여(10/28, ADR-19) ──────────────────────────────

/** 빌릴 수 있는 이동식 장비 종류. 회의실에 붙은 설비(EQUIPMENT: 화면·화상회의·화이트보드)와 따로예요. */
export const LOAN_KINDS = ['빔프로젝터', '노트북', '무선 마이크', '웹캠', '스피커폰', 'HDMI 젠더'] as const;
export type LoanKind = (typeof LOAN_KINDS)[number];

/** 사람별 하루 채팅 자동 실행 상한(ADR-19). 넘으면 카드로만 보여 줘요. */
export const AUTO_DAILY_LIMIT = 5;

/** 회의실 설비 상태(총무가 바꿔요). 점검 중인 설비는 찾기 조건에 맞지 않아요. */
export type FacilityStatus = 'ok' | 'repair';

/** 내 장비 대여 한 줄. 내 대여만 와요. */
interface MyLoan {
  id: string;
  kind: LoanKind;
  /** "빔프로젝터 1" */
  itemName: string;
  /** 가져갈 곳(보관 위치) */
  home: string;
  start: string;
  end: string;
  when: string;
  /** 회의에 붙여 빌렸으면 그 회의실 이름 */
  roomName: string | null;
  /** 시작 전이면 [대여 취소], 쓰는 중이면 [반납]. 확인 시트를 먼저 띄우는 고정 버튼이에요. */
  endAction: CardAction;
}

/** GET /api/rooms/my-loans. enabled가 거짓이면(회의실 쓰기 끔) 칸을 숨겨요. */
export interface MyLoansResponse {
  enabled: boolean;
  items: MyLoan[];
}

/** POST /api/rooms/chat 본문. 글은 이 요청의 메모리에서만 다루고 저장하지 않아요(R13). */
export interface RoomChatRequest {
  text: string;
  /** 같은 요청이 두 번 와도 한 번만 실행해요(영수증). 보낼 때마다 새로 만들어요. */
  requestId: string;
  /** 다른 페이지에서 옮겨 와 사람이 보내기를 누르지 않은 문장이에요. 시키는 말이어도 자동으로 실행하지 않고 카드로만 보여 줘요. */
  noAuto?: boolean;
  /** 되묻기에 답할 때(ADR-30 초안). 서버가 준 토큰을 그대로 돌려보내요. 화면 메모리에만 두고 URL·브라우저 저장소에 넣지 않아요. */
  reask?: { token: string };
  /** 앞 대화 맥락(ADR-31 초안). 바로 앞 답이 준 토큰이에요. 화면 메모리에만 둬요. */
  context?: { token: string };
}

/** 되묻기(ADR-30 초안). 빠진 칸 하나를 짧게 묻고, 고를 수 있으면 버튼 글자를 줘요. */
export interface RoomChatAsk {
  question: string;
  /** 누르면 그 글자를 답으로 보내요. 비면 글로 답해요. */
  choices: string[];
  /** 이미 알아들은 칸을 봉인한 값. 5분 뒤 만료, 한 번만 써요. */
  token: string;
  /**
   * 비어 있는 시간 전부(12/21): 날짜별 묶음이에요. 버튼에는 times를 보이고, 누르면 prefix + 시각("내일 오전 9시")을 답으로 보내요.
   * choices에도 같은 답 글이 모두 들어 있어요.
   */
  groups?: { label: string; prefix: string; times: string[] }[];
}

export interface RoomChatResponse {
  /** 말풍선 한 줄 */
  reply: string;
  cards: Card[];
  /** 이 요청으로 예약·대여가 생겼는지(내 예약 목록을 다시 불러요) */
  changed: boolean;
  /** 모델이 실제로 해석했는지("AI 정리" 표시) */
  aiParsed: boolean;
  /** 알아들은 것(11/5 시험). 해석 라벨만이에요. */
  read?: ReadNote;
  /** 되묻기(ADR-30 초안) */
  ask?: RoomChatAsk;
  /** 이번에 찾거나 잡은 조건을 봉인한 값(ADR-31 초안). 다음 문장에 같이 보내면 "4시로"처럼 이어 말할 수 있어요. 10분 뒤 만료돼요. */
  context?: string;
  /** 앞 대화에 이어 붙여 찾았는지(ADR-31 초안) */
  continued?: boolean;
  /** 읽기 도구로 찾아본 순서(ADR-33 초안). 서버가 만든 한 줄씩이에요. byModel이면 AI가 고른 순서예요. */
  trace?: { steps: string[]; byModel: boolean };
}
