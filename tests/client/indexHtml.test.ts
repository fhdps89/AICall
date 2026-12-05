import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// QA 18행(낮음): favicon 404와 `apple-mobile-web-app-capable` 지원 중단 경고.
describe('S6 화면 index.html 머리말', () => {
  for (const file of ['client/index.html', 'publish/client/index.html']) {
    it(`${file}: 파비콘 링크와 표준 mobile-web-app-capable을 함께 둔다`, () => {
      const html = readFileSync(file, 'utf8');
      expect(html).toContain('rel="icon"');
      expect(html).toContain('href="/favicon.svg"');
      expect(html).toContain('<meta name="mobile-web-app-capable" content="yes"');
      expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes"');
    });
  }

  it('파비콘 파일이 소스(client/public)와 커밋된 게시 빌드(publish/client)에 모두 있고 같다', () => {
    expect(existsSync('client/public/favicon.svg')).toBe(true);
    expect(existsSync('publish/client/favicon.svg')).toBe(true);
    expect(readFileSync('publish/client/favicon.svg', 'utf8')).toBe(readFileSync('client/public/favicon.svg', 'utf8'));
  });

  it('게시 빌드가 새 알림 켜기 안내 문구를 포함한다(소스만 고치고 빌드를 안 올리는 실수 방지)', () => {
    const html = readFileSync('publish/client/index.html', 'utf8');
    const entry = /src="\/(assets\/[^"]+\.js)"/.exec(html);
    expect(entry).not.toBeNull();
    expect(readFileSync(`publish/client/${entry![1]}`, 'utf8')).toContain('알림 허용 창에서 허용을 고르지 않아');
  });
});
