-- applied-if: select to_regprocedure('private.is_admin()') is not null
-- Supabase 보안 어드바이저 경고 정리
--
-- 1) Public / Signed-In Users Can Execute SECURITY DEFINER Function (8건)
--    is_admin(), may_write(), sync_like_count(), sync_comment_count() 가 public 에
--    있어서 /rest/v1/rpc/<이름> 으로 누구나 부를 수 있었다. 앱은 이 함수들을 rpc 로
--    부르지 않는다. RLS 정책과 트리거만 쓴다.
--
--    EXECUTE 를 회수하면 안 된다. 정책은 요청한 롤(anon·authenticated) 권한으로
--    평가되므로, 회수하는 순간 posts 읽기 정책의 is_admin() 부터 실패한다.
--    그래서 권한은 그대로 두고 API 에 노출되지 않는 private 스키마로 옮긴다.
--    정책과 트리거는 함수를 이름이 아니라 OID 로 들고 있어서 옮긴 뒤에도 그대로
--    돈다(pg_policies 에는 private.is_admin() 으로 보인다). anon·authenticated 에게
--    private 스키마 USAGE 는 주지 않는다 — 정책 안의 호출에는 필요 없다.
--
-- 2) Function Search Path Mutable (2건)
--    touch_updated_at(), stamp_published_at() 에 search_path 를 고정한다.
--    본문이 now() 와 NEW 의 컬럼만 쓰므로 빈 search_path 로 충분하다.
--
-- 운영 DB 에는 2026-12-02 에 SQL Editor 로 적용했다. 같은 트랜잭션 안에서
-- 비로그인 글 목록(is_admin), 필자 글 수정(may_write·트리거), 좋아요·댓글 카운터를
-- 실제로 돌려 본 뒤 커밋했다(시험 데이터는 되돌림). 몇 번을 돌려도 결과가 같다.
--
-- 남는 경고 하나(Leaked Password Protection Disabled)는 Auth 설정이고 Pro 플랜
-- 이상에서만 켤 수 있다. 이 앱은 가입·로그인을 매직 링크로 하므로 사용자가
-- 비밀번호를 정하는 경로가 없다.

create schema if not exists private;
revoke all on schema private from public;
comment on schema private is 'API(PostgREST)에 노출하지 않는 내부 함수. RLS 정책·트리거 전용.';

do $$
begin
  if to_regprocedure('public.is_admin()') is not null then
    alter function public.is_admin() set schema private;
  end if;
  if to_regprocedure('public.may_write()') is not null then
    alter function public.may_write() set schema private;
  end if;
  if to_regprocedure('public.sync_like_count()') is not null then
    alter function public.sync_like_count() set schema private;
  end if;
  if to_regprocedure('public.sync_comment_count()') is not null then
    alter function public.sync_comment_count() set schema private;
  end if;
end
$$;

alter function public.touch_updated_at() set search_path = '';
alter function public.stamp_published_at() set search_path = '';
