import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  auditCommit,
  isCodePath,
  isTestPath,
  parseNameStatus,
  rangeFromEvent,
  renderSummary,
} from './commit-audit.mjs';

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  'commit-audit.mjs',
);
const c = (subject, body = '', parents = ['p']) => ({
  sha: 'a'.repeat(40),
  subject,
  body,
  parents,
});
const A = (path) => ({ status: 'A', path });
const M = (path) => ({ status: 'M', path });

describe('paths', () => {
  it('classifies code vs test paths', () => {
    assert.ok(isCodePath('apps/api/src/modules/x/x.service.ts'));
    assert.ok(isCodePath('packages/ui/src/components/button.tsx'));
    assert.ok(!isCodePath('packages/config/eslint/next.mjs'));
    assert.ok(!isCodePath('docs/guide/x.md'));
    assert.ok(!isCodePath('apps/api/src/modules/otel/README.md'));
    assert.ok(isCodePath('src/app/index.tsx')); // 단독 앱 레포
    assert.ok(isTestPath('apps/api/src/x.service.spec.ts'));
    assert.ok(isTestPath('apps/api/test/app.e2e-spec.ts'));
    assert.ok(isTestPath('apps/web/src/app/__tests__/page.test.tsx'));
    // Python (uv 워크스페이스)
    assert.ok(isCodePath('apps/api/src/api/modules/x/service.py'));
    assert.ok(!isCodePath('packages/agent-core/pyproject.toml'));
    assert.ok(isTestPath('packages/agent-core/src/agent_core/test_tools.py'));
    assert.ok(isTestPath('apps/api/tests/e2e/test_runs.py'));
    assert.ok(isTestPath('apps/api/tests/conftest.py'));
  });
});

describe('parseNameStatus', () => {
  it('parses rename lines', () => {
    assert.deepEqual(
      parseNameStatus('M\ta.ts\nR100\tsrc/old.ts\tsrc/new.ts\n'),
      [
        { status: 'M', path: 'a.ts' },
        {
          status: 'R',
          from: 'src/old.ts',
          path: 'src/new.ts',
        },
      ],
    );
  });
});

describe('auditCommit', () => {
  it('errors on non-conventional subject', () => {
    const r = auditCommit(c('update stuff'), []);
    assert.equal(r.errors.length, 1);
  });

  it('skips merge and release commits', () => {
    assert.ok(auditCommit(c('Merge branch x', '', ['a', 'b']), []).skipped);
    assert.ok(
      auditCommit(c('chore(release): v1.0.0 [skip ci]'), [
        M('apps/api/package.json'),
      ]).skipped,
    );
    // Python 앱 = VERSION
    assert.ok(
      auditCommit(c('chore(release): v1.0.0 [skip ci]'), [
        M('apps/api/VERSION'),
        M('apps/worker/VERSION'),
      ]).skipped,
    );
  });
});

describe('rangeFromEvent', () => {
  it('pull_request uses base..head', () => {
    assert.deepEqual(
      rangeFromEvent(
        'pull_request',
        { pull_request: { base: { sha: 'b' }, head: { sha: 'h' } } },
        'main',
      ),
      { range: 'b..h' },
    );
  });

  it('push with before uses before..after', () => {
    assert.deepEqual(
      rangeFromEvent(
        'push',
        { before: 'b1', after: 'a1', ref: 'refs/heads/x' },
        'main',
      ),
      {
        range: 'b1..a1',
        fallback: 'a1',
      },
    );
  });

  it('first push of default branch audits only the head', () => {
    assert.deepEqual(
      rangeFromEvent(
        'push',
        { before: '0000000', after: 'a1', ref: 'refs/heads/main' },
        'main',
      ),
      {
        single: 'a1',
      },
    );
  });
});

describe('renderSummary', () => {
  it('renders a row per commit with verdict', () => {
    const out = renderSummary(
      [
        {
          sha: 'abcdef1234',
          subject: 'feat: a | b',
          type: 'feat',
          errors: [],
          warnings: ['w'],
          skipped: false,
        },
      ],
      { strict: false, repoUrl: null },
    );
    assert.match(out, /\| abcdef1 \| feat: a \\\| b \|/);
    assert.match(out, /⚠️ \|$/m);
  });
});

describe('cli (real git repo)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'commit-audit-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const sh = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const write = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const run = (...args) => {
    try {
      return {
        code: 0,
        out: execFileSync('node', [SCRIPT, ...args], {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, GITHUB_STEP_SUMMARY: '' },
        }),
      };
    } catch (err) {
      return { code: err.status, out: `${err.stdout}${err.stderr}` };
    }
  };

  sh('init', '-q', '-b', 'main');
  sh('config', 'user.email', 't@example.com');
  sh('config', 'user.name', 't');

  it('passes a clean commit and fails a docs commit that changes code', () => {
    write('README.md', '# r\n');
    sh('add', '.');
    sh('commit', '-qm', 'chore: init');

    write('apps/api/src/a.ts', 'export const a = 1;\n');
    sh('add', '.');
    sh('commit', '-qm', 'feat(a): add a');
    const ok = run('--sha', 'HEAD');
    assert.equal(ok.code, 0, ok.out);

    write('apps/api/src/a.ts', 'export const a = 2;\n');
    sh('add', '.');
    sh('commit', '-qm', 'docs: sneak a code change');
    const bad = run('--range', 'HEAD~2..HEAD');
    assert.equal(bad.code, 1);
    assert.match(bad.out, /docs type 커밋이 배포 산출물/);
  });
});

describe('review round 1 regressions', () => {
  it('errors when a docs/ci typed commit changes code', () => {
    const r = auditCommit(c('docs(spec): draft api spec +1 (#12)'), [
      A('apps/api/src/a.ts'),
      A('docs/guide.md'),
    ]);
    assert.ok(
      r.errors.some((e) => e.startsWith('docs type 커밋이 배포 산출물')),
    );
  });

  it('only skips release commits that touch nothing but app versions', () => {
    assert.ok(
      auditCommit(c('chore(release): v1.0.0 [skip ci]'), [
        M('apps/api/package.json'),
      ]).skipped,
    );
    const sneaky = auditCommit(c('chore(release): tidy'), [
      A('apps/api/src/a.ts'),
    ]);
    assert.equal(sneaky.skipped, false);
  });

  it('skips the root commit and non-merge back-merge subjects are audited', () => {
    assert.equal(
      auditCommit(c('Initial commit', '', []), [A('README.md')]).skipReason,
      'root',
    );
    assert.equal(
      auditCommit(c('chore: back-merge v1.0.1 into develop'), [M('README.md')])
        .skipped,
      false,
    );
  });

  it('accepts git default revert subjects', () => {
    for (const subject of [
      'Revert "feat(auth): add login"',
      'Revert "feat(auth): add login (#12)" (#13)', // GitHub Revert PR 을 squash 머지
    ]) {
      const r = auditCommit(c(subject), [M('README.md')]);
      assert.equal(r.type, 'revert', subject);
      assert.deepEqual(r.errors, [], subject);
    }
  });

  it('new branch push excludes other remote branches', () => {
    assert.deepEqual(
      rangeFromEvent(
        'push',
        { before: '0000000', after: 'a1', ref: 'refs/heads/feat/x' },
        'main',
      ),
      {
        newBranch: 'feat/x',
        after: 'a1',
      },
    );
  });
});

describe('review round 2 regressions', () => {
  it('accepts git Reapply subjects', () => {
    assert.equal(
      auditCommit(c('Reapply "feat: b"'), [M('README.md')]).type,
      'revert',
    );
  });

  it('errors when a ci/docs commit changes deploy outputs', () => {
    for (const path of [
      'docker/api.Dockerfile',
      'apps/api/package.json',
      'pnpm-lock.yaml',
      'apps/web/next.config.ts',
      'apps/web/vite.config.ts',
      'apps/web/pnpm-lock.yaml',
      'apps/web/pnpm-workspace.yaml',
      'apps/web/index.html',
      'apps/web/public/logo.svg',
      'package.json',
      'apps/api/tsconfig.build.json',
      'apps/mobile/eas.json',
      'apps/mobile/app.config.ts',
      'eas.json',
      'app.config.ts',
      'assets/icon.png',
      'tsconfig.json',
      'metro.config.js',
      'apps/api/pyproject.toml',
      'uv.lock',
      'apps/api/migrations/versions/0001_init.py',
      'apps/api/alembic.ini',
      'pyproject.toml',
      'apps/api/VERSION',
    ]) {
      const r = auditCommit(c('ci: bump node'), [M(path)]);
      assert.ok(
        r.errors.some((e) => e.startsWith('ci type 커밋이 배포 산출물')),
        path,
      );
    }
    // 워크플로우 · 루트 도구(scripts/ 도구 · lint · e2e 설정)는 배포 산출물 아님
    for (const path of [
      '.github/workflows/ci.yml',
      'scripts/sync.mjs',
      'eslint.config.mjs',
      'apps/web/eslint.config.js',
      'playwright.config.ts',
    ]) {
      assert.deepEqual(
        auditCommit(c('ci: tweak tooling'), [M(path)]).errors,
        [],
        path,
      );
    }
    // 삭제도 배포 산출물 변경 · src 안 README 는 아님
    assert.equal(
      auditCommit(c('docs: drop'), [{ status: 'D', path: 'apps/api/src/a.ts' }])
        .errors.length,
      1,
    );
    assert.deepEqual(
      auditCommit(c('docs(otel): fix typo'), [
        M('apps/api/src/modules/otel/README.md'),
      ]).errors,
      [],
    );
  });
});

describe('cli: non-ASCII paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'commit-audit-utf8-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const sh = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8' });

  it('classifies Korean-named deploy paths (no git path quoting)', () => {
    sh('init', '-q', '-b', 'main');
    sh('config', 'user.email', 't@example.com');
    sh('config', 'user.name', 't');
    writeFileSync(join(dir, 'README.md'), '# r\n');
    sh('add', '.');
    sh('commit', '-qm', 'chore: init');
    mkdirSync(join(dir, 'apps/web/src'), { recursive: true });
    writeFileSync(join(dir, 'apps/web/src/로그인.ts'), 'export {};\n');
    sh('add', '.');
    sh('commit', '-qm', 'docs: add login page');
    let out = '';
    try {
      execFileSync('node', [SCRIPT, '--sha', 'HEAD'], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_STEP_SUMMARY: '' },
      });
    } catch (err) {
      out = `${err.stdout}${err.stderr}`;
    }
    assert.match(out, /apps\/web\/src\/로그인\.ts/);
  });
});
