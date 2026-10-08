-- applied-if: select coalesce((select relrowsecurity from pg_class where oid = to_regclass('public.schema_migrations')), false)
-- 마이그레이션 기록 테이블을 잠근다
--
-- Supabase 보안 어드바이저가 critical 로 잡았다 — rls_disabled_in_public.
--
-- scripts/db-migrate.mjs 가 schema_migrations 를 public 에 만드는데, 거기에
-- RLS 를 켜지 않았다. Supabase 는 public 의 새 테이블에 anon·authenticated
-- 접근을 기본으로 주므로(마이그레이션 3 의 alter default privileges 주석),
-- 이 테이블은 프로젝트 URL 을 아는 누구에게나 열려 있었다.
--
-- 들어 있는 내용 자체는 파일 이름과 실행 시각뿐이라 유출로 잃을 것은 적다.
-- 문제는 쓰기 쪽이다. 바깥에서 행을 넣을 수 있으면 실행기가 "이미 적용됨"
-- 으로 보고 마이그레이션을 건너뛴다 — 스키마가 조용히 어긋난다.
--
-- 이 테이블은 앱이 건드리지 않는다. 직접 접속(DATABASE_URL)으로만 읽고 쓴다.
-- 그래서 정책을 하나도 만들지 않는다. RLS 가 켜져 있고 정책이 없으면 전부
-- 거부이고, 그게 정확히 원하는 상태다.
--
-- check_rls.sql 이 다섯 테이블만 보고 이걸 놓쳤다. 같은 종류의 구멍을 다시
-- 놓치지 않도록, 아래 질의로 public 의 모든 테이블을 한 번에 본다:
--
--   select relname from pg_class c
--   join pg_namespace n on n.oid = c.relnamespace
--   where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity;

do $$
begin
  if to_regclass('public.schema_migrations') is null then
    return;
  end if;

  execute 'revoke all on public.schema_migrations from anon, authenticated';
  execute 'alter table public.schema_migrations enable row level security';
end
$$;
