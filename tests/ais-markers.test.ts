import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AIS_APP_ID = '1bc322d0-1646-4556-a8fb-a70e9638dc34';

function readJson(rel: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')) as Record<string, unknown>;
}

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('AIS app markers and SDK major', () => {
  it('declares @google/genai ^2.24.0 and installs a 2.x SDK (same major as the v2.10.0 tree that published cleanly)', () => {
    const pkg = readJson('package.json') as { dependencies: Record<string, string> };
    expect(pkg.dependencies['@google/genai']).toBe('^2.24.0');
    const installed = readJson('node_modules/@google/genai/package.json') as { version: string };
    expect(String(installed.version).split('.')[0]).toBe('2');
  });

  it('keeps metadata.json with the server-side Gemini capability', () => {
    const meta = readJson('metadata.json') as { capabilities: string[] };
    expect(meta.capabilities).toEqual(['MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API']);
  });

  it('keeps the .aistudio artifacts directory for this AIS app id', () => {
    const dir = path.join(ROOT, '.aistudio', 'artifacts', 'brain', AIS_APP_ID);
    expect(fs.existsSync(path.join(dir, 'implementation_plan.md'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'implementation_plan.md.metadata.json'))).toBe(true);
  });

  it('does not read process.env.FIREBASE_PROJECT_ID or other FIREBASE_* project variables (only FIREBASE_SERVICE_ACCOUNT_JSON is allowed)', () => {
    const files = [
      path.join(ROOT, 'server.ts'),
      ...listTsFiles(path.join(ROOT, 'server')),
      ...listTsFiles(path.join(ROOT, 'spikes')),
    ];
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      const hits = [...text.matchAll(/process\.env\.(FIREBASE_[A-Z0-9_]+)/g)].map((m) => m[1]);
      for (const name of hits) {
        expect(name, `${path.relative(ROOT, file)} reads ${name}`).toBe('FIREBASE_SERVICE_ACCOUNT_JSON');
      }
    }
  });

  it('client-sdk-write.ts exits 1 with a missing-argument line when no config file path is given and ignores FIREBASE_PROJECT_ID', () => {
    const tsx = path.join(ROOT, 'node_modules', '.bin', 'tsx');
    const env = { ...process.env, FIREBASE_PROJECT_ID: 'FAKE_PROJECT_ID_SHOULD_BE_IGNORED' };
    const res = spawnSync(tsx, ['spikes/s0-1/client-sdk-write.ts'], { cwd: ROOT, env, encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('CLIENT_WRITE_MISSING_ARG');
    expect(res.stdout).not.toContain('FAKE_PROJECT_ID_SHOULD_BE_IGNORED');
  });

  it('client-sdk-write.ts exits 1 with INVALID_FIREBASE_WEB_CONFIG_FILE for a missing file path', () => {
    const tsx = path.join(ROOT, 'node_modules', '.bin', 'tsx');
    const res = spawnSync(tsx, ['spikes/s0-1/client-sdk-write.ts', path.join(ROOT, 'does-not-exist.json')], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('INVALID_FIREBASE_WEB_CONFIG_FILE');
  });
});
