import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Login } from '../../client/src/pages/Login.js';

const NAMES = ['VITE_FIREBASE_API_KEY', 'VITE_FIREBASE_AUTH_DOMAIN', 'VITE_FIREBASE_PROJECT_ID', 'VITE_FIREBASE_APP_ID'] as const;

afterEach(() => vi.unstubAllEnvs());

describe('S6-3 로그인용 Firebase 웹 설정', () => {
  it('4개 값이 모두 있으면 로그인 버튼이 켜지고 설정 없음 문구가 없다', () => {
    for (const name of NAMES) vi.stubEnv(name, `test-${name}`);
    const markup = renderToStaticMarkup(<Login />);
    expect(markup).not.toContain('disabled');
    expect(markup).not.toContain('Firebase 웹 설정이 없습니다');
  });

  it('값이 비어 있으면 버튼이 꺼지고 빠진 이름을 알려 준다(경계: 4개 모두 빈 값)', () => {
    for (const name of NAMES) vi.stubEnv(name, '');
    const markup = renderToStaticMarkup(<Login />);
    expect(markup).toContain('disabled');
    for (const name of NAMES) expect(markup).toContain(name);
  });

  it('커밋된 publish/client 번들에 4개 값이 비어 있지 않게 들어 있다(빈 환경으로 다시 빌드해 커밋하는 실수 방지)', () => {
    const html = readFileSync('publish/client/index.html', 'utf8');
    const entry = /src="\/(assets\/[^"]+\.js)"/.exec(html);
    expect(entry).not.toBeNull();
    const bundle = readFileSync(`publish/client/${entry![1]}`, 'utf8');
    for (const name of NAMES) expect(bundle).toMatch(new RegExp(`${name}:"[^"]+"`));
  });
});
