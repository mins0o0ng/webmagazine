#!/usr/bin/env node
/**
 * next/font/google 이 Google Fonts 의 "확장자 없는 글꼴 주소" 에서 죽는 문제를 고친다.
 *
 * 2026년 가을부터 Google Fonts 가 next/font 의 요청에 가끔
 * https://fonts.gstatic.com/l/font?kit=... 처럼 확장자가 없는 주소를 준다.
 * Next 15.5.x 의 로더는 주소 끝에서 확장자를 뽑으면서 결과가 있다고 가정해서
 * (`/\.(woff|woff2|...)$/.exec(url)[1]`) 빌드가 이렇게 멈춘다.
 *
 *   TypeError: Cannot read properties of null (reading '1')
 *     at …/@next/font/dist/google/loader.js:122
 *
 * 2026-12-02 Vercel 프로덕션·프리뷰 빌드가 둘 다 이걸로 실패했다(코드 변경과 무관).
 * Next 16.4.3 에서 고쳐졌지만(확장자 → CSS 의 format() 힌트 → woff2 순으로 판단)
 * 15.5.x 에는 반영되지 않았다(15.5.29 까지 같은 줄).
 *
 * 그래서 설치 직후(postinstall) 그 한 줄만 같은 규칙으로 바꾼다.
 * - 이미 바뀌어 있으면 아무것도 하지 않는다. 몇 번을 돌려도 같다.
 * - 그 줄을 못 찾으면(Next 를 올려 코드가 바뀐 경우) 알리기만 하고 넘어간다.
 *   설치는 실패시키지 않는다.
 *
 * Next 를 16.4.3 이상으로 올리면 이 파일과 package.json 의 postinstall 을 지운다.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const MARK = '/* webmagazine: extensionless google font url */';
const BROKEN = 'const ext = /\\.(woff|woff2|eot|ttf|otf)$/.exec(googleFontFileUrl)[1];';
const FIXED = `const ext = ${MARK} (/\\.(woff|woff2|eot|ttf|otf)$/.exec(googleFontFileUrl) || [])[1] || (() => {
                const hint = /^\\)\\s*format\\(\\s*['"]?([a-z0-9-]+)/i.exec(fontFaceDeclarations.split(googleFontFileUrl)[1] || '');
                const format = hint ? hint[1].toLowerCase() : 'woff2';
                return { truetype: 'ttf', opentype: 'otf', 'embedded-opentype': 'eot', woff: 'woff' }[format] || 'woff2';
            })();`;

let loader;
try {
  loader = path.join(
    path.dirname(require.resolve('next/package.json')),
    'dist/compiled/@next/font/dist/google/loader.js',
  );
} catch {
  process.exit(0); // next 가 아직 설치되지 않았다 — 할 일이 없다
}

let src;
try {
  src = readFileSync(loader, 'utf8');
} catch {
  process.exit(0);
}

if (src.includes(MARK)) {
  console.log('[patch-next-font] 이미 고쳐져 있습니다.');
  process.exit(0);
}

if (!src.includes(BROKEN)) {
  console.warn('[patch-next-font] 고칠 줄이 없습니다. Next 가 바뀌었다면 이 스크립트는 지워도 됩니다.');
  process.exit(0);
}

writeFileSync(loader, src.replace(BROKEN, FIXED));
console.log('[patch-next-font] next/font/google 로더가 확장자 없는 글꼴 주소를 받도록 고쳤습니다.');
