/**
 * §1.4 정적 아키텍처 가드 7종.
 *
 * 각 가드는 합성 위반 문자열로 자기 검증을 한다(가드가 위반을 실제로 잡는지 증명).
 * 실제 저장소 스캔은 두 부류로 나뉜다.
 *   - 대상 디렉터리가 이미 있는 가드(1, 4, 6, 7과 server/domain을 보는 2, 5): 스캔한 파일이 0개면 실패한다.
 *   - 가드 2, 3, 5의 server/modules, server/internal은 S1-1 시점에 아직 없다. 없다는 사실 자체를 명시적으로 단언하고,
 *     그동안은 합성 자기 검증만이 가드를 지킨다. 디렉터리가 생기면 같은 테스트가 자동으로 그 파일들을 스캔하고,
 *     그때 스캔 파일 수가 0이면 실패한다. 즉 "스캔했다"고 주장하는 가드는 실제로 파일을 읽은 경우뿐이다.
 *
 * 주석 제거는 문자열·템플릿·정규식 리터럴 문맥을 보는 작은 토크나이저다. 판단이 애매하면 지우지 않아 오탐 쪽으로 기운다.
 *
 * 가드 6(§1.4 6번 금지어 3종)의 검사 범위:
 *   - 검사: server/, client/, shared/(있으면), spikes/, prompts/, .github/ 아래 모든 파일,
 *           그리고 저장소 루트 바로 아래의 모든 파일(index.html, metadata.json, eslint.config.js, tsconfig*.json,
 *           package.json, firestore.rules, server.ts, vite 설정 등)
 *   - 명시적 제외(예외): tests/, docs/, 모든 *.md, spikes/golden/(골든 음성 자료), package-lock.json(생성 파일)
 *   이유: docs/design의 업무지시서·설계서는 이 단어를 「금지 문구」로 적고 있다. 테스트 파일은 가드가 위반을 실제로
 *   잡는지 합성 문자열로 증명하려면 금지어가 필요하다. tests/server/adapters/drive.test.ts에도 tests/ 전체를 훑는
 *   별도 스캔이 있어서, 이 파일은 금지어를 리터럴로 적지 않고 조각을 이어 붙여 만든다.
 *   이 예외 목록은 docs/ARCHITECTURE.md §5에도 같은 내용으로 적는다.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);
const BINARY_EXTENSIONS = new Set(['.mp3', '.pcm', '.wav', '.png', '.jpg', '.jpeg', '.ico', '.woff', '.woff2']);

interface SourceFile {
  rel: string;
  content: string;
}

function toRel(absolute: string): string {
  return path.relative(REPO_ROOT, absolute).split(path.sep).join('/');
}

function walk(absoluteDir: string, accept: (rel: string) => boolean): SourceFile[] {
  if (!existsSync(absoluteDir)) {
    return [];
  }
  const files: SourceFile[] = [];
  for (const entry of readdirSync(absoluteDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const full = path.join(absoluteDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walk(full, accept));
    } else if (entry.isFile()) {
      const rel = toRel(full);
      if (accept(rel)) {
        files.push({ rel, content: readFileSync(full, 'utf8') });
      }
    }
  }
  return files;
}

function scanDir(relDir: string, accept: (rel: string) => boolean = () => true): SourceFile[] {
  return walk(path.join(REPO_ROOT, relDir), accept);
}

/** 저장소 루트 바로 아래의 파일만(하위 디렉터리는 들어가지 않는다). */
function scanRootFiles(accept: (rel: string) => boolean): SourceFile[] {
  return readdirSync(REPO_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && accept(entry.name))
    .map((entry) => ({ rel: entry.name, content: readFileSync(path.join(REPO_ROOT, entry.name), 'utf8') }));
}

const isScript = (rel: string): boolean => /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(rel);

// 이 문자 뒤의 '/'는 정규식 리터럴의 시작으로 본다. ')' ']' '}' 뒤는 나눗셈으로 본다.
const REGEX_PRECEDING_CHARS = new Set([
  '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', ';', '+', '-', '*', '%', '<', '>', '~', '^',
]);
const REGEX_PRECEDING_WORDS = new Set([
  'return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'else', 'do', 'yield', 'await',
]);

function canStartRegex(emitted: string): boolean {
  let end = emitted.length;
  while (end > 0 && /\s/.test(emitted[end - 1] as string)) {
    end -= 1;
  }
  if (end === 0) {
    return true;
  }
  if (REGEX_PRECEDING_CHARS.has(emitted[end - 1] as string)) {
    return true;
  }
  const word = /[A-Za-z_$][\w$]*$/.exec(emitted.slice(Math.max(0, end - 16), end))?.[0];
  return word !== undefined && REGEX_PRECEDING_WORDS.has(word);
}

/**
 * // 와 블록 주석만 지운다(줄 수는 유지). 문자열·템플릿(${} 안 코드 포함)·정규식 리터럴 안의 내용은 그대로 둔다.
 * 정규식인지 나눗셈인지 애매한 자리는 나눗셈으로 본다. 정규식을 나눗셈으로 잘못 보면 그 안의 // 가 주석 취급되어
 * 뒤 코드가 가려질 수 있으므로, 정규식 쪽 판정 조건을 넓게(연산자·키워드 뒤 전부) 잡았다.
 */
export function stripComments(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;

  const copyQuoted = (quote: string): void => {
    out += quote;
    i += 1;
    while (i < n) {
      const c = source[i] as string;
      if (c === '\\') {
        out += source.slice(i, i + 2);
        i += 2;
      } else if (c === '\n') {
        return; // 닫히지 않은 문자열은 줄 끝에서 끝낸다
      } else {
        out += c;
        i += 1;
        if (c === quote) {
          return;
        }
      }
    }
  };

  const copyRegex = (): void => {
    let inClass = false;
    out += '/';
    i += 1;
    while (i < n) {
      const c = source[i] as string;
      if (c === '\n') {
        return;
      }
      if (c === '\\') {
        out += source.slice(i, i + 2);
        i += 2;
        continue;
      }
      out += c;
      i += 1;
      if (c === '[') {
        inClass = true;
      } else if (c === ']') {
        inClass = false;
      } else if (c === '/' && !inClass) {
        return;
      }
    }
  };

  const copyTemplate = (): void => {
    out += '`';
    i += 1;
    while (i < n) {
      const c = source[i] as string;
      if (c === '\\') {
        out += source.slice(i, i + 2);
        i += 2;
      } else if (c === '`') {
        out += c;
        i += 1;
        return;
      } else if (c === '$' && source[i + 1] === '{') {
        out += '${';
        i += 2;
        scanCode(true);
      } else {
        out += c;
        i += 1;
      }
    }
  };

  const scanCode = (inTemplateExpression: boolean): void => {
    let depth = 0;
    while (i < n) {
      const c = source[i] as string;
      const next = source[i + 1];
      if (c === '/' && next === '/') {
        while (i < n && source[i] !== '\n') {
          i += 1;
        }
      } else if (c === '/' && next === '*') {
        i += 2;
        while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
          out += source[i] === '\n' ? '\n' : '';
          i += 1;
        }
        i += 2;
        out += ' '; // 주석을 지워도 양옆 토큰이 붙지 않게 한다
      } else if (c === '"' || c === "'") {
        copyQuoted(c);
      } else if (c === '`') {
        copyTemplate();
      } else if (c === '/' && canStartRegex(out)) {
        copyRegex();
      } else if (c === '}' && inTemplateExpression && depth === 0) {
        out += c;
        i += 1;
        return;
      } else {
        if (c === '{') {
          depth += 1;
        } else if (c === '}' && depth > 0) {
          depth -= 1;
        }
        out += c;
        i += 1;
      }
    }
  };

  scanCode(false);
  return out;
}

/** 패턴에 걸리는 파일 경로 목록. 위반 합성 문자열 검증에도 같은 함수를 쓴다. */
export function findViolations(
  files: SourceFile[],
  patterns: RegExp[],
  options: { stripComments?: boolean } = {},
): string[] {
  const violations: string[] = [];
  for (const file of files) {
    const text = options.stripComments ? stripComments(file.content) : file.content;
    for (const pattern of patterns) {
      if (pattern.test(text)) {
        violations.push(`${file.rel}: ${pattern}`);
      }
    }
  }
  return violations;
}

const synthetic = (content: string): SourceFile[] => [{ rel: 'synthetic.ts', content }];

// 1
const CONSOLE_PATTERNS = [
  /\bconsole\s*\.\s*[A-Za-z_$]/, // console.log, console.table, globalThis.console.warn ...
  /\bconsole\s*\[/, // console['log']
  /=\s*(?:globalThis\s*\.\s*)?console\b/, // const c = console; const { log } = console;
];
// 2
const NO_ARG_NEW_DATE = /\bnew\s+Date\s*\(\s*\)/;
const DATE_NOW = /\bDate\s*\.\s*now\s*\(/;
// 3
const SET_INTERVAL = /\bsetInterval\s*\(/;
const SET_TIMEOUT = /\bsetTimeout\s*\(/;
const TIMEOUT_ALLOWED_FILE = 'server/lib/requestTimeout.ts';
// 4
const FIRESTORE_IMPORT = /firebase\/firestore/;
const WEB_SPEECH = /\b(webkit)?SpeechRecognition\b/;
// 5
const GEMINI_LITERAL = /(['"`])[^'"`\n]*gemini-[^'"`\n]*\1/;
// 6
const TERM_COLLECTION_GROUP = ['collection', 'Group('].join('');
const TERM_PUBLIC_LINK = ['any', 'oneWithLink'].join('');
const TERM_PERMISSION_CREATE = ['permis', 'sions.create'].join('');
const escapeRegExp = (term: string): string => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const FORBIDDEN_REPO_TERMS = [TERM_COLLECTION_GROUP, TERM_PUBLIC_LINK, TERM_PERMISSION_CREATE].map(
  (term) => new RegExp(escapeRegExp(term)),
);

/** setTimeout 허용 파일(server/lib/requestTimeout.ts)만 빼고 setTimeout 호출을 찾는다. */
export function findSetTimeoutViolations(files: SourceFile[]): string[] {
  return findViolations(
    files.filter((file) => file.rel !== TIMEOUT_ALLOWED_FILE),
    [SET_TIMEOUT],
    { stripComments: true },
  );
}

export function trackedUnder(trackedFiles: string[], prefix: string): string[] {
  return trackedFiles.filter((file) => file.startsWith(prefix));
}

export function missingGitignoreLines(gitignore: string, required: string[]): string[] {
  const lines = new Set(gitignore.split(/\r?\n/).map((line) => line.trim()));
  return required.filter((line) => !lines.has(line));
}

function gitTrackedFiles(): string[] | undefined {
  try {
    const output = execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' });
    return output.split('\n').filter((line) => line.length > 0);
  } catch {
    return undefined;
  }
}

/**
 * 가드 2, 3, 5처럼 아직 없는 디렉터리가 섞여 있는 스캔용.
 * 존재하는 디렉터리가 하나라도 있으면 스캔 파일이 0개일 수 없다.
 * 전부 없으면 없다는 사실을 명시적으로 단언하고 빈 목록을 돌려준다(이 경우 합성 자기 검증만 가드를 지킨다).
 */
function scanGuardedDirs(dirs: string[]): SourceFile[] {
  const present = dirs.filter((dir) => existsSync(path.join(REPO_ROOT, dir)));
  const files = dirs.flatMap((dir) => scanDir(dir, isScript));
  if (present.length > 0) {
    expect(files.length).toBeGreaterThan(0);
  } else {
    expect(dirs.some((dir) => existsSync(path.join(REPO_ROOT, dir)))).toBe(false);
    expect(files).toEqual([]);
  }
  return files;
}

describe('comment stripper (self-check)', () => {
  const NEW_DATE = [NO_ARG_NEW_DATE];
  const detects = (code: string): boolean => findViolations(synthetic(code), NEW_DATE, { stripComments: true }).length > 0;

  it('removes line and block comments but keeps line count', () => {
    expect(stripComments('a // x\nb /* y\nz */ c')).toBe('a \nb \n  c');
    expect(detects('// new Date()')).toBe(false);
    expect(detects('/* new Date() */')).toBe(false);
    expect(detects('/* x */ new Date()')).toBe(true);
    expect(detects('new/**/Date()')).toBe(true);
  });

  it('does not let // inside regex literals hide later code on the same line', () => {
    expect(detects('const r = /\\/\\//; new Date()')).toBe(true);
    expect(detects('const r = /[/]/; new Date()')).toBe(true);
    expect(detects('const ok = x.replace(/\\//g, "-"); new Date()')).toBe(true);
    expect(detects('return /a\\//.test(s) && new Date()')).toBe(true);
  });

  it('does not let // inside strings or template literals hide later code', () => {
    expect(detects("const u = 'http://x'; new Date()")).toBe(true);
    expect(detects('const u = "http://x"; new Date()')).toBe(true);
    expect(detects('const u = `http://x/${a}//y`; new Date()')).toBe(true);
    expect(detects('const u = `a ${`b//${c}`} d`; new Date()')).toBe(true);
    expect(detects("const q = 'it\\'s // fine'; new Date()")).toBe(true);
  });

  it('still removes real comments after strings, regexes, template expressions and divisions', () => {
    expect(detects("const u = 'http://x'; // new Date()")).toBe(false);
    expect(detects('const r = /a/; // new Date()')).toBe(false);
    expect(detects('const half = total / 2; // new Date()')).toBe(false);
    expect(detects('const t = `${a /* new Date() */}`;')).toBe(false);
    expect(detects('const t = `x ${y}`; // new Date()')).toBe(false);
  });

  it('keeps detecting code that follows an unterminated string on the next line', () => {
    expect(detects("const bad = 'oops\nnew Date()")).toBe(true);
  });
});

describe('static architecture guards (§1.4)', () => {
  it('guard 1: no console.* in server/ except exactly one call in server/logger.ts', () => {
    const serverFiles = scanDir('server', isScript);
    expect(serverFiles.length).toBeGreaterThan(0);
    expect(serverFiles.some((file) => file.rel === 'server/logger.ts')).toBe(true);

    // 자기 검증: 가드가 위반을 실제로 잡는다
    const options = { stripComments: true };
    for (const code of [
      "console.log('x');",
      "console.info('x');",
      "console.warn('x');",
      "console.error('x');",
      "console.debug('x');",
      "console.table('x');",
      "console['log']('x');",
      'const c = console;',
      'const { log } = console;',
      'const log = console.log;',
      'const { warn } = globalThis.console;',
      'globalThis.console.log(1);',
    ]) {
      expect(findViolations(synthetic(code), CONSOLE_PATTERNS, options), code).not.toHaveLength(0);
    }
    expect(findViolations(synthetic('// console.log(1)'), CONSOLE_PATTERNS, options)).toHaveLength(0);
    expect(findViolations(synthetic('const consoleLike = 1; const x = myconsole.log;'), CONSOLE_PATTERNS, options)).toHaveLength(0);
    expect(isScript('server/x.js') && isScript('server/x.mjs') && isScript('server/x.cjs') && isScript('server/x.ts')).toBe(true);
    expect(isScript('server/x.json')).toBe(false);

    const outsideLogger = serverFiles.filter((file) => file.rel !== 'server/logger.ts');
    expect(findViolations(outsideLogger, CONSOLE_PATTERNS, options)).toEqual([]);

    const logger = serverFiles.find((file) => file.rel === 'server/logger.ts') as SourceFile;
    const loggerCode = stripComments(logger.content);
    const calls = CONSOLE_PATTERNS.flatMap((pattern) => loggerCode.match(new RegExp(pattern.source, 'g')) ?? []);
    expect(calls).toHaveLength(1);
  });

  it('guard 2: no argument-less new Date() or Date.now() in server/domain, server/modules, server/internal', () => {
    const patterns = [NO_ARG_NEW_DATE, DATE_NOW];
    const options = { stripComments: true };

    // 자기 검증
    expect(findViolations(synthetic('const a = new Date();'), patterns, options)).toHaveLength(1);
    expect(findViolations(synthetic('const a = new  Date( );'), patterns, options)).toHaveLength(1);
    expect(findViolations(synthetic('const a = Date.now();'), patterns, options)).toHaveLength(1);
    expect(findViolations(synthetic('const a = new Date(ms);'), patterns, options)).toHaveLength(0);
    expect(findViolations(synthetic('// new Date()\n/* Date.now() */ const a = 1;'), patterns, options)).toHaveLength(0);
    expect(findViolations(synthetic('const r = /\\/\\//; new Date()'), patterns, options)).toHaveLength(1);

    // server/modules, server/internal은 아직 없다(scanGuardedDirs가 명시적으로 단언). 생기면 자동으로 스캔한다.
    const files = scanGuardedDirs(['server/domain', 'server/modules', 'server/internal']);
    expect(findViolations(files, patterns, options)).toEqual([]);
  });

  it('guard 3: no setInterval in server/modules, server/internal; setTimeout only in server/lib/requestTimeout.ts', () => {
    const options = { stripComments: true };

    // 자기 검증
    expect(findViolations(synthetic('setInterval(fn, 1);'), [SET_INTERVAL], options)).toHaveLength(1);
    expect(findViolations(synthetic('setTimeout(fn, 1);'), [SET_TIMEOUT], options)).toHaveLength(1);
    expect(findViolations(synthetic('// setTimeout(fn, 1)'), [SET_TIMEOUT], options)).toHaveLength(0);

    // setTimeout 허용 매처: requestTimeout.ts 경로에서는 통과하고 다른 경로에서는 걸린다
    const timeoutCall = 'setTimeout(fn, 1);';
    expect(findSetTimeoutViolations([{ rel: 'server/lib/requestTimeout.ts', content: timeoutCall }])).toEqual([]);
    expect(findSetTimeoutViolations([{ rel: 'server/modules/call/relay.ts', content: timeoutCall }])).toHaveLength(1);
    expect(findSetTimeoutViolations([{ rel: 'server/lib/other.ts', content: timeoutCall }])).toHaveLength(1);
    expect(findSetTimeoutViolations([{ rel: 'server/lib/requestTimeout.ts.bak', content: timeoutCall }])).toHaveLength(1);

    expect(existsSync(path.join(REPO_ROOT, TIMEOUT_ALLOWED_FILE))).toBe(true);
    // 스캔 범위(server/modules, server/internal)는 아직 없는 디렉터리다. 생기면 자동으로 스캔한다.
    // requestTimeout.ts는 범위 밖(server/lib)이라 허용 목록은 범위를 넓힐 때를 위한 매처이고, 위 합성 검증이 그 동작을 지킨다.
    const files = scanGuardedDirs(['server/modules', 'server/internal']);
    expect(findViolations(files, [SET_INTERVAL], options)).toEqual([]);
    expect(findSetTimeoutViolations(files)).toEqual([]);
  });

  it('guard 4: no firebase/firestore import or SpeechRecognition in client/', () => {
    const files = scanDir('client', (rel) => !BINARY_EXTENSIONS.has(path.extname(rel)));
    expect(files.length).toBeGreaterThan(0);

    // 자기 검증
    expect(findViolations(synthetic("import { getFirestore } from 'firebase/firestore';"), [FIRESTORE_IMPORT])).toHaveLength(1);
    expect(findViolations(synthetic('new SpeechRecognition()'), [WEB_SPEECH])).toHaveLength(1);
    expect(findViolations(synthetic('new webkitSpeechRecognition()'), [WEB_SPEECH])).toHaveLength(1);
    expect(findViolations(synthetic("import { getAuth } from 'firebase/auth';"), [FIRESTORE_IMPORT, WEB_SPEECH])).toHaveLength(0);

    expect(findViolations(files, [FIRESTORE_IMPORT, WEB_SPEECH])).toEqual([]);
  });

  it('guard 5: no gemini- string literal in server/domain, server/modules', () => {
    const options = { stripComments: true };

    // 자기 검증
    expect(findViolations(synthetic("const m = 'gemini-2.5-flash';"), [GEMINI_LITERAL], options)).toHaveLength(1);
    expect(findViolations(synthetic('const m = "gemini-live";'), [GEMINI_LITERAL], options)).toHaveLength(1);
    expect(findViolations(synthetic('const m = `x-gemini-y`;'), [GEMINI_LITERAL], options)).toHaveLength(1);
    expect(findViolations(synthetic('// "gemini-live" is owned by models.ts'), [GEMINI_LITERAL], options)).toHaveLength(0);

    // server/modules는 아직 없다(scanGuardedDirs가 명시적으로 단언). 생기면 자동으로 스캔한다.
    const files = scanGuardedDirs(['server/domain', 'server/modules']);
    expect(findViolations(files, [GEMINI_LITERAL], options)).toEqual([]);
  });

  it('guard 6: no collection-group / public-link / permission-create terms in code/config (tests/, docs/, *.md excluded)', () => {
    // 자기 검증
    expect(findViolations(synthetic(`db.${TERM_COLLECTION_GROUP}"x")`), FORBIDDEN_REPO_TERMS)).toHaveLength(1);
    expect(findViolations(synthetic(`type: '${TERM_PUBLIC_LINK}'`), FORBIDDEN_REPO_TERMS)).toHaveLength(1);
    expect(findViolations(synthetic(`drive.${TERM_PERMISSION_CREATE}({})`), FORBIDDEN_REPO_TERMS)).toHaveLength(1);
    expect(findViolations(synthetic('db.collectionGroupX'), FORBIDDEN_REPO_TERMS)).toHaveLength(0);
    expect(findViolations(synthetic('db.collection("x")'), FORBIDDEN_REPO_TERMS)).toHaveLength(0);

    // 명시적 예외: *.md, spikes/golden/, package-lock.json(생성 파일), 바이너리. tests/ 와 docs/ 는 아래에서 디렉터리째 고르지 않는다.
    const accept = (rel: string): boolean =>
      !rel.endsWith('.md') &&
      rel !== 'package-lock.json' &&
      !rel.startsWith('spikes/golden/') &&
      !BINARY_EXTENSIONS.has(path.extname(rel));
    const files = [
      ...['server', 'client', 'shared', 'spikes', 'prompts', '.github'].flatMap((dir) => scanDir(dir, accept)),
      ...scanRootFiles(accept),
    ];
    const scanned = new Set(files.map((file) => file.rel));
    expect(files.length).toBeGreaterThan(0);
    expect(files.some((file) => file.rel.startsWith('server/'))).toBe(true);
    expect(files.some((file) => file.rel.startsWith('client/'))).toBe(true);
    expect(files.some((file) => file.rel.startsWith('.github/'))).toBe(true);
    // 루트 설정 파일이 실제로 스캔 대상에 들어 있다
    for (const rootFile of [
      'index.html',
      'metadata.json',
      'eslint.config.js',
      'tsconfig.json',
      'tsconfig.build.json',
      'package.json',
      'firestore.rules',
      'server.ts',
      'client/vite.config.ts',
    ]) {
      expect(scanned.has(rootFile), rootFile).toBe(true);
    }
    expect(files.some((file) => file.rel.startsWith('tests/') || file.rel.startsWith('docs/'))).toBe(false);
    expect(files.some((file) => file.rel.endsWith('.md') || file.rel === 'package-lock.json')).toBe(false);

    expect(findViolations(files, FORBIDDEN_REPO_TERMS)).toEqual([]);
  });

  it('guard 7: .gitignore lists secret/golden/audio patterns and no spikes/golden/ file is tracked', () => {
    const required = ['.env*', 'spikes/golden/', '*.mp3', '*.pcm'];

    // 자기 검증
    expect(missingGitignoreLines('node_modules/\n', required)).toEqual(required);
    expect(missingGitignoreLines('.env*\nspikes/golden/\n*.mp3\n*.pcm\n', required)).toEqual([]);
    expect(trackedUnder(['spikes/golden/a.mp3', 'server/app.ts'], 'spikes/golden/')).toEqual(['spikes/golden/a.mp3']);
    expect(trackedUnder(['spikes/s0-1/main.ts'], 'spikes/golden/')).toEqual([]);

    const gitignore = readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
    expect(missingGitignoreLines(gitignore, required)).toEqual([]);

    const tracked = gitTrackedFiles();
    if (tracked) {
      expect(tracked.length).toBeGreaterThan(0);
      expect(trackedUnder(tracked, 'spikes/golden/')).toEqual([]);
    } else {
      // git을 쓸 수 없으면 파일시스템으로 대신 확인한다
      const goldenDir = path.join(REPO_ROOT, 'spikes', 'golden');
      expect(existsSync(goldenDir) && statSync(goldenDir).isDirectory()).toBe(false);
    }
  });
});
