-- 사내 카페 "늘 먹던 걸로"(12/8 사용자 결정, ADR-29 보강·ADR-21 예외): 한 사람이 달마다 메뉴·옵션 묶음을 몇 잔 시켰는지만 세는 표예요.
-- 주문 기록은 그대로 [입금 확인] 7일 뒤 지워요. 지울 때 취소·청구에서 뺀 주문을 빼고 잔 수만 이 표에 더해요(repo.purgePaid).
-- 칸은 가명 ID·달·메뉴 ID·옵션 이름·잔 수뿐이에요. 주문 시각·픽업 시각·금액·주문 번호·IdP 주체는 넣지 않아요.
-- 이번 달과 지난 2달(3달)만 두고 카페 모듈 retention이 그보다 앞 달을 지워요. 재직 재확인에서 퇴사로 끊긴 사람은 바로 지워요.
-- 본인 "늘 먹던 걸로" 카드를 채우는 데만 쓰고 화면·API·LLM·총무 화면에 내보내지 않아요.
-- 넓히기만 해요: 새 표 하나예요.
create table cafe_usual_counts (
  pseudonym_id text not null,
  month text not null check (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  menu_id text not null check (menu_id ~ '^[a-z0-9-]{1,40}$'),
  -- 고른 옵션 이름(정렬). 메뉴가 정한 이름만 들어가요.
  options text[] not null default '{}',
  cups integer not null check (cups >= 1),
  primary key (pseudonym_id, month, menu_id, options)
);
-- 보관 지우기(3달 지난 달)
create index cafe_usual_counts_month on cafe_usual_counts (month);
