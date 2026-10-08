#!/usr/bin/env node
/**
 * 마이그레이션 실행기.
 *
 *   npm run db:migrate            아직 안 돌린 파일만 순서대로
 *   npm run db:migrate -- --dry   무엇이 돌아갈지만 본다
 *   npm run db:migrate -- --adopt 이미 손으로 만든 DB 의 현재 상태를 인정하고 기록만 한다
 *   npm run db:migrate -- --redo 20260906020000_lock_anon.sql
 *
 * 왜 만들었나: 지금까지는 supabase/migrations/ 의 파일을 사람이 SQL Editor 에
 * 하나씩 붙여넣어야 했다. 파일이 넷이 되면서 "순서대로 전부 돌렸는가" 를 사람이
 * 기억해야 하는 상태가 됐고, 그건 기억으로 관리할 일이 아니다.
 *
 * 실행 이력은 DB 의 schema_migrations 에 남는다. 그래서 몇 번을 돌려도
 * 안 돌린 것만 돌아간다.
 *
 * DATABASE_URL 이 필요하다 — service_role 키로는 임의 SQL 을 실행할 수 없다
 * (PostgREST 는 테이블만 노출한다). Supabase 대시보드
 * Settings → Database → Connection string → URI 를 한 번만 복사해 .env.local 에 넣는다.
 *
 * 이미 존재하는 DB: M1~M2 를 SQL Editor 에서 손으로 실행한 프로젝트에는
 * schema_migrations 기록이 없다. 그대로 돌리면 1번부터 다시 실행하려다
 * "이미 존재함" 으로 멈춘다. 그래서 각 마이그레이션 파일 첫 줄에
 *
 *   -- applied-if: <true/false 를 돌려주는 SQL>
 *
 * 를 심어 두었다. --adopt 는 그 질의를 돌려 이미 적용된 파일을 실행하지 않고
 * 기록만 한다. 기록이 비어 있는데 스키마가 이미 있으면 그냥 실행하지 않고
 * --adopt 를 쓰라고 멈춘다 — 남의 DB 를 반쯤 밟는 것보다 낫다.
 *
 * 트랜잭션: 파일 하나가 통째로 한 트랜잭션이다. 중간에 실패하면 그 파일은
 * 아무것도 적용되지 않는다. `ALTER TYPE ... ADD VALUE` 처럼 트랜잭션 안에서
 * 돌 수 없는 문장이 필요하면 파일 첫 줄에 `-- no-transaction` 을 적는다.
 */

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { resolveDatabaseUrl } from './db-url.mjs';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'supabase', 'migrations');

const resolved = resolveDatabaseUrl();
if ('error' in resolved) {
  console.error('');
  for (const line of resolved.error) console.error(line);
  console.error('');
  console.error('  service_role 키로는 안 됩니다 — 그 키는 테이블만 다루고 DDL 은 못 돌립니다.');
  console.error('');
  process.exit(2);
}
const url = resolved.url;

const args = process.argv.slice(2);
const dryRun = args.includes('--dry');
const adopt = args.includes('--adopt');
const redo = args.includes('--redo') ? args[args.indexOf('--redo') + 1] : null;

/**
 * Supabase 는 TLS 를 쓰지만 인증서 체인이 로컬 신뢰 저장소에 없는 경우가 많다.
 * 연결 자체는 암호화되고 대상 호스트를 우리가 직접 적었으므로 이 설정으로 붙인다.
 *
 * 로컬 Postgres(`supabase start` 나 개발용 인스턴스)는 TLS 를 안 켜는 게 보통이라
 * 호스트를 보고 끈다. 켜면 붙지 않는다.
 */
function isLocal(connectionString) {
  try {
    const host = new URL(connectionString).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

const client = new pg.Client({
  connectionString: url,
  ssl: isLocal(url) ? false : { rejectUnauthorized: false },
});

/**
 * 접속이 실패했을 때 무엇을 잘못 넣었는지 짚어준다.
 *
 * DATABASE_URL 은 사람이 손으로 조립하는 유일한 값이라 틀리는 방식이 정해져 있다.
 * 비밀번호는 절대 찍지 않는다 — 로그가 CI 에 남는다.
 */
function diagnose(err) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return ['DATABASE_URL 이 URL 형식이 아닙니다. postgresql:// 로 시작해야 합니다.'];
  }

  const user = decodeURIComponent(u.username || '');
  const pass = u.password || '';
  const lines = [`접속 대상: ${u.hostname}:${u.port || 5432}  사용자: ${user || '(없음)'}`];
  const authFailed = /password authentication failed|SASL|no password supplied/i.test(
    err.message,
  );

  if (/YOUR-PASSWORD|\[|\]/.test(pass)) {
    lines.push('');
    lines.push('비밀번호 자리에 [YOUR-PASSWORD] 자리표시자가 그대로 있습니다.');
    lines.push('대괄호까지 지우고 실제 데이터베이스 비밀번호로 바꾸세요.');
    return lines;
  }

  // Supavisor(풀러)는 사용자명에 프로젝트 ref 가 붙어야 한다.
  if (/pooler\.supabase\.com$/.test(u.hostname) && !user.includes('.')) {
    lines.push('');
    lines.push('풀러 주소인데 사용자명이 "postgres" 입니다.');
    lines.push('풀러는 postgres.<프로젝트ref> 형식을 요구합니다.');
    lines.push('대시보드의 Connect → Session pooler 문자열을 통째로 다시 복사하세요');
    lines.push('(직접 연결 문자열의 사용자명을 풀러 주소에 붙이면 이 오류가 납니다).');
    return lines;
  }

  if (authFailed) {
    lines.push('');
    lines.push(`비밀번호가 거부됐습니다. (출처: ${resolved.source})`);
    if (resolved.source === 'SUPABASE_DB_PASSWORD') {
      lines.push('');
      lines.push('인코딩 문제는 아닙니다 — 실행기가 직접 인코딩했습니다.');
      lines.push('남은 원인은 값 자체입니다:');
      lines.push('  1. 계정(supabase.com 로그인) 비밀번호가 아니라 데이터베이스 비밀번호여야 합니다.');
      lines.push('     Settings → Database → Reset database password 에서 새로 정할 수 있습니다.');
      lines.push('  2. secret 에 붙여넣을 때 앞뒤 공백이나 줄바꿈, 따옴표가 섞이지 않았는지 보세요.');
      lines.push('  3. 풀러 주소면 사용자명이 postgres.<프로젝트ref> 여야 합니다.');
    } else {
      lines.push('');
      lines.push('URL 안에 비밀번호를 직접 넣으셨습니다. 특수문자가 있으면 이 방식은 깨집니다.');
      lines.push('URL 은 [YOUR-PASSWORD] 그대로 두고, 비밀번호 원문을 SUPABASE_DB_PASSWORD 에');
      lines.push('따로 넣으세요. 인코딩은 실행기가 합니다.');
    }
  }

  return lines;
}

async function main() {
  await client.connect();

  await client.query(`
    create table if not exists schema_migrations (
      name   text primary key,
      run_at timestamptz not null default now()
    )
  `);

  // 만들자마자 잠근다. Supabase 는 public 의 새 테이블에 anon·authenticated
  // 접근을 기본으로 준다 — 그대로 두면 프로젝트 URL 을 아는 누구나 이 표를
  // 읽고 쓴다. 실제로 보안 어드바이저가 critical(rls_disabled_in_public) 로
  // 잡았고, 바깥에서 행을 넣을 수 있으면 실행기가 마이그레이션을 건너뛴다.
  //
  // 이 테이블은 앱이 건드리지 않는다. 정책을 만들지 않으므로 RLS 가 전부
  // 거부하고, 직접 접속(여기)만 남는다. 몇 번을 돌려도 결과가 같다.
  // anon·authenticated 는 Supabase 의 롤이다. 평범한 Postgres 에는 없을 수
  // 있으므로 없으면 조용히 넘어간다 — 그 환경에는 애초에 노출될 경로가 없다.
  await client
    .query('revoke all on schema_migrations from anon, authenticated')
    .catch(() => {});
  await client.query('alter table schema_migrations enable row level security');

  const files = (await readdir(DIR)).filter((f) => f.endsWith('.sql')).sort();
  if (files.length === 0) {
    console.log('마이그레이션 파일이 없습니다.');
    return;
  }

  const { rows } = await client.query('select name from schema_migrations');
  const done = new Set(rows.map((r) => r.name));

  if (redo) {
    if (!files.includes(redo)) {
      throw new Error(`그런 파일이 없습니다: ${redo}\n  있는 파일: ${files.join(', ')}`);
    }
    done.delete(redo);
    console.log(`--redo ${redo}\n`);
  }

  let pending = redo ? [redo] : files.filter((f) => !done.has(f));

  /* --- 이미 손으로 만든 DB 를 인정한다 ------------------------------------ */
  if (!redo && pending.length > 0) {
    const already = [];
    for (const name of pending) {
      const sql = await readFile(path.join(DIR, name), 'utf8');
      const probe = sql.match(/^\s*--\s*applied-if:\s*(.+)$/m)?.[1]?.trim();
      if (!probe) continue;
      try {
        const { rows: r } = await client.query(`select (${probe}) as hit`);
        if (r[0]?.hit === true) already.push(name);
      } catch {
        // 판별 질의가 실패하면 "아직 아님" 으로 본다. 실행기가 대신 판단하지 않는다.
      }
    }

    if (already.length > 0 && !adopt) {
      console.log('이 데이터베이스에는 이미 적용된 마이그레이션이 있습니다:');
      for (const f of already) console.log(`  ${f}`);
      console.log('');
      console.log('기록(schema_migrations)에는 없지만 스키마에는 있습니다.');
      console.log('SQL Editor 에서 손으로 실행한 프로젝트에서 흔한 상태입니다.');
      console.log('');
      console.log('그대로 실행하면 "이미 존재함" 으로 멈춥니다. 현재 상태를 인정하려면:');
      console.log('');
      console.log('  npm run db:migrate -- --adopt');
      console.log('');
      console.log('위 파일들을 실행하지 않고 적용된 것으로 기록한 뒤,');
      console.log('나머지만 순서대로 돌립니다.');
      process.exitCode = 2;
      return;
    }

    if (adopt && already.length > 0) {
      console.log(`이미 적용된 것으로 기록합니다 (${already.length}개, 실행하지 않음):`);
      for (const name of already) {
        await client.query(
          'insert into schema_migrations (name) values ($1) on conflict do nothing',
          [name],
        );
        console.log(`  ${name}  기록만`);
      }
      console.log('');
      pending = pending.filter((f) => !already.includes(f));
    }
  }

  if (pending.length === 0) {
    console.log(`이미 최신입니다. (${files.length}개 전부 적용됨)`);
    return;
  }

  console.log(`적용할 마이그레이션 ${pending.length}개:`);
  for (const f of pending) console.log(`  ${f}`);
  console.log('');

  if (dryRun) {
    console.log('--dry 이므로 실행하지 않았습니다.');
    return;
  }

  for (const name of pending) {
    const sql = await readFile(path.join(DIR, name), 'utf8');
    // 첫 줄의 지시자. 트랜잭션 안에서 돌 수 없는 문장이 있는 파일용.
    const inTransaction = !/^\s*--\s*no-transaction/m.test(sql.slice(0, 200));

    process.stdout.write(`  ${name} ... `);
    try {
      if (inTransaction) await client.query('begin');
      await client.query(sql);
      await client.query('insert into schema_migrations (name) values ($1) on conflict do nothing', [
        name,
      ]);
      if (inTransaction) await client.query('commit');
      console.log('OK');
    } catch (err) {
      if (inTransaction) await client.query('rollback').catch(() => {});
      console.log('실패');
      console.error(`\n${name} 에서 멈췄습니다:\n  ${err.message}\n`);
      if (inTransaction) {
        console.error('이 파일의 변경은 롤백됐습니다. 앞의 파일들은 적용된 상태입니다.');
        console.error('고친 뒤 다시 돌리면 남은 것부터 이어서 실행합니다.\n');
      }
      throw err;
    }
  }

  // PostgREST 는 스키마를 캐시한다. DDL 직후에 붙으면 방금 만든 컬럼을
  // "schema cache 에 없다" 며 거부한다 — Supabase 가 알아서 다시 읽지만 몇 초
  // 늦고, CI 는 그 몇 초를 기다려 주지 않는다. 직접 깨운다.
  await client.query(`notify pgrst, 'reload schema'`);

  console.log('\n끝났습니다. 다음: supabase/check_rls.sql 로 권한을 확인하세요.');
}

main()
  .then(() => client.end())
  .catch(async (err) => {
    await client.end().catch(() => {});
    if (!/에서 멈췄습니다/.test(err.message)) console.error(`\n${err.message}\n`);
    // 접속 단계에서 죽었으면 무엇이 틀렸는지 짚어준다.
    if (/authentication|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|SASL|password/i.test(err.message)) {
      for (const line of diagnose(err)) console.error(line);
      console.error('');
    }
    process.exit(1);
  });
