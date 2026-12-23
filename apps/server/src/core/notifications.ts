import { type AppDestination, type DeskNotification, type ModuleKind, type NotificationsResponse, recordCutoff, type Role } from '@one-line-desk/shared';
import type { Db, Queryable } from './db';
import type { DeskUser } from './user';

// 앱 안 알림(10/26, ADR-16). 받는 쪽은 한 사람 또는 한 부서, 또는 한 역할(11/6 사내 카페 총무, 11/25 보관 감시 운영자)이에요.
// 알림 글에는 내용(문의 글 등)을 넣지 않아요. 무슨 일인지와 볼 페이지만 넣고, 내용은 그 페이지에서 권한을 확인한 뒤 보여 줘요.

interface NotifyInput {
  module: ModuleKind | 'core';
  title: string;
  page: AppDestination;
}

/** 알림을 받을 수 있는 역할. 역할은 IdP 그룹이라 사람 목록이 없어서, 읽을 때 그 사람의 지금 역할로 걸러요(R17). */
type AudienceRole = Extract<Role, 'facilities' | 'operator'>;

/** 알림 목록·읽음 표시에 필요한 사람 정보. roles가 없으면 역할 알림은 보이지 않아요. */
type Reader = Pick<DeskUser, 'pseudonymId' | 'department'> & { roles?: readonly Role[] };

const LIST_LIMIT = 30;
const KST_MS = 9 * 60 * 60 * 1000;
const kstIso = (at: number) => `${new Date(at + KST_MS).toISOString().slice(0, 19)}+09:00`;

export class Notifier {
  constructor(
    private readonly db: Db,
    private readonly now: () => number,
  ) {}

  /** 쓰기 트랜잭션 안에서 같이 넣어요. 쓰기가 되돌려지면 알림도 없어요. */
  async toUser(q: Queryable, pseudonymId: string, n: NotifyInput): Promise<void> {
    await q.query('insert into notifications (audience_pseudonym, module, title, page, created_at) values ($1, $2, $3, $4, $5)', [
      pseudonymId,
      n.module,
      n.title.slice(0, 120),
      n.page,
      new Date(this.now()).toISOString(),
    ]);
  }

  /**
   * 여러 사람에게 한 사람씩 같은 알림을 보내요(11/6 새 공지 알림 대상). 사람마다 한 줄이라 읽음도 사람마다예요.
   * 같은 가명 ID가 두 번 와도 한 줄만 넣어요. 쓰기 트랜잭션 안에서 같이 넣어요.
   */
  async toUsers(q: Queryable, pseudonymIds: readonly string[], n: NotifyInput): Promise<number> {
    const ids = [...new Set(pseudonymIds)];
    if (!ids.length) return 0;
    await q.query('insert into notifications (audience_pseudonym, module, title, page, created_at) select unnest($1::text[]), $2, $3, $4, $5', [
      ids,
      n.module,
      n.title.slice(0, 120),
      n.page,
      new Date(this.now()).toISOString(),
    ]);
    return ids.length;
  }

  /** 부서 전체에 보내요. 보낸 사람이 같은 부서면 그 사람은 빼요. */
  async toDepartment(q: Queryable, department: string, n: NotifyInput, excludePseudonym?: string): Promise<void> {
    await q.query('insert into notifications (audience_department, exclude_pseudonym, module, title, page, created_at) values ($1, $2, $3, $4, $5, $6)', [
      department,
      excludePseudonym ?? null,
      n.module,
      n.title.slice(0, 120),
      n.page,
      new Date(this.now()).toISOString(),
    ]);
  }

  /**
   * 한 역할 전체에 보내요(11/6 사내 카페: 한도 요청 → 총무). 보낸 사람이 그 역할이면 그 사람은 빼요.
   * 받는 사람은 읽을 때 역할을 다시 계산해서 정해요. 역할이 빠진 사람에게는 더는 보이지 않아요.
   */
  async toRole(q: Queryable, role: AudienceRole, n: NotifyInput, excludePseudonym?: string): Promise<void> {
    await q.query('insert into notifications (audience_role, exclude_pseudonym, module, title, page, created_at) values ($1, $2, $3, $4, $5, $6)', [
      role,
      excludePseudonym ?? null,
      n.module,
      n.title.slice(0, 120),
      n.page,
      new Date(this.now()).toISOString(),
    ]);
  }

  /** 7일(RECORD_KEEP_DAYS) 지난 알림을 지워요(읽음 표시도 같이 지워져요). 서버가 한 시간마다 불러요(L-33). */
  async purge(): Promise<void> {
    const cutoff = new Date(recordCutoff(this.now())).toISOString();
    await this.db.query('delete from notifications where created_at < $1', [cutoff]);
  }

  /**
   * 내 알림(나에게 온 것 + 내 부서에 온 것 + 내 역할에 온 것). 7일 지난 알림은 보여 주지 않아요.
   * 읽기에서는 지우지 않아요. 15초마다 오는 폴링이 사람마다 DELETE를 돌리지 않게 해요(10/29 개선 회의 A6). 지우기는 보관 잡이 해요.
   */
  async list(user: Reader): Promise<NotificationsResponse> {
    const cutoff = new Date(recordCutoff(this.now())).toISOString();
    const { rows } = await this.db.query<{ id: string; title: string; page: DeskNotification['page']; created: number; read: boolean }>(
      `select n.id::text as id, n.title, n.page,
              (extract(epoch from n.created_at) * 1000)::float8 as created,
              (r.notification_id is not null) as read
         from notifications n
         left join notification_reads r on r.notification_id = n.id and r.pseudonym_id = $1
        where (n.audience_pseudonym = $1
               or ((n.audience_department = $2 or n.audience_role = any($4::text[])) and coalesce(n.exclude_pseudonym, '') <> $1))
          and n.created_at >= $3
        order by n.created_at desc, n.id desc
        limit ${LIST_LIMIT}`,
      [user.pseudonymId, user.department, cutoff, [...(user.roles ?? [])]],
    );
    const items = rows.map((r) => ({ id: r.id, title: r.title, page: r.page, createdAt: kstIso(r.created), read: r.read }));
    return { unread: items.filter((i) => !i.read).length, items };
  }

  /**
   * 읽지 않은 내 알림 수(홈 채팅 에이전트 아침 정리, ADR-34 초안). 모듈 또는 알림 글로 골라 수만 돌려줘요.
   * 알림 글에는 내용이 없어서(이름·날짜·사유 0) 세기만 해요. 7일 지난 알림은 세지 않아요.
   */
  async unreadCount(user: Reader, pick: { module?: ModuleKind | 'core'; title?: string }): Promise<number> {
    const cutoff = new Date(recordCutoff(this.now())).toISOString();
    const { rows } = await this.db.query<{ n: number }>(
      `select count(*)::int as n
         from notifications n
         left join notification_reads r on r.notification_id = n.id and r.pseudonym_id = $1
        where (n.audience_pseudonym = $1
               or ((n.audience_department = $2 or n.audience_role = any($4::text[])) and coalesce(n.exclude_pseudonym, '') <> $1))
          and n.created_at >= $3
          and r.notification_id is null
          and ($5::text is null or n.module = $5)
          and ($6::text is null or n.title = $6)`,
      [user.pseudonymId, user.department, cutoff, [...(user.roles ?? [])], pick.module ?? null, pick.title ?? null],
    );
    return rows[0]?.n ?? 0;
  }

  /** 읽음 표시. ids가 없으면 내게 보이는 알림을 모두 읽음으로 해요. 남의 알림 ID는 걸러져요. */
  async markRead(user: Reader, ids?: string[]): Promise<void> {
    await this.db.query(
      `insert into notification_reads (notification_id, pseudonym_id)
       select n.id, $1 from notifications n
        where (n.audience_pseudonym = $1
               or ((n.audience_department = $2 or n.audience_role = any($4::text[])) and coalesce(n.exclude_pseudonym, '') <> $1))
          and ($3::bigint[] is null or n.id = any($3::bigint[]))
       on conflict do nothing`,
      [user.pseudonymId, user.department, ids ?? null, [...(user.roles ?? [])]],
    );
  }
}
