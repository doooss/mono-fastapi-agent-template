#!/usr/bin/env node
// 커밋 단위 감사 (ci.yml "Commit audit" job) — 의존성 없음.
//
// 각 커밋을 따로 보고 Actions 요약에 표로 남긴다.
//   error   : Conventional Commits 형식 위반 ·
//             docs / ci type 커밋이 배포 산출물을 변경 (릴리스 · 배포에서 빠지므로)
//   warning : subject 72자 초과
//   COMMIT_AUDIT_STRICT=true → warning 도 실패 처리
//
// usage: node commit-audit.mjs --event            GitHub 이벤트(push / pull_request)에서 범위 계산
//        node commit-audit.mjs --range <a..b>     임의 범위
//        node commit-audit.mjs --sha <sha>        커밋 하나
//        node commit-audit.mjs --pr-title <files.json>  PR 제목(env PR_TITLE) = squash 머지 subject 를
//                                                   PR 전체 변경 파일(gh api pulls/N/files --slurp)로 감사

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

import {
  escapeCommandData,
  isMainModule,
  isReleaseCommit,
  NON_DEPLOY_TYPES,
  parseCommit,
  TYPES,
} from './release.mjs';

export { escapeCommandData, TYPES };

// 앱 버전 파일 (release.mjs set-version) — Node = package.json, Python = VERSION.
// 모노레포 = apps/*/…, 단독 앱 레포 = 루트
const RELEASE_FILE_RE = /^(apps\/[^/]+\/)?(package\.json|VERSION)$/;

const MAX_COMMITS = 200;
const ZERO_SHA = /^0+$/;

// ─── pure ───────────────────────────────────────────────────

// src 아래 코드 (src 안 README 같은 문서 제외) — 모노레포 apps / packages, 단독 레포 루트 src
export function isCodePath(path) {
  return /^((apps|packages)\/.+\/)?src\//.test(path) && !/\.md$/i.test(path);
}

// 배포 산출물에 영향을 주는 경로 — 코드 + 이미지 / 의존성 / 빌드 설정 / 정적 파일 / 마이그레이션
export function isDeployPath(path) {
  return (
    isCodePath(path) ||
    /^docker\//.test(path) ||
    // Node (pnpm · turbo)
    /^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|turbo\.json)$/.test(
      path,
    ) ||
    /^(apps|packages)\/[^/]+\/(package|tsconfig[^/]*|nest-cli|app|eas)\.json$/.test(
      path,
    ) ||
    /^(apps|packages)\/[^/]+\/[^/]+\.config\.[cm]?[jt]s$/.test(path) ||
    // 설치 · 런타임 버전 설정
    /^(\.npmrc|\.nvmrc|\.node-version)$/.test(path) ||
    // Python (uv · alembic)
    /^(pyproject\.toml|uv\.lock|\.python-version)$/.test(path) ||
    /^(apps|packages)\/[^/]+\/(pyproject\.toml|VERSION|alembic\.ini)$/.test(
      path,
    ) ||
    /^apps\/[^/]+\/(public|scripts|assets|migrations)\//.test(path) ||
    // 단독 앱 레포 루트 — 번들 · 앱 설정만 (eslint · playwright 설정, scripts/ 도구는 제외)
    /^(app|metro|babel|next|postcss|vite|tailwind)\.config\.[cm]?[jt]s$/.test(
      path,
    ) ||
    /^(Dockerfile|\.dockerignore)$/.test(path) ||
    /^(app|eas|tsconfig)\.json$/.test(path) ||
    /^(public|assets)\//.test(path) ||
    /^packages\/config\//.test(path)
  );
}

export function isTestPath(path) {
  return (
    /\.(spec|test|e2e-spec)\.[cm]?[jt]sx?$/.test(path) ||
    /(^|\/)__tests__\//.test(path) ||
    /(^|\/)(test_[^/]+|[^/]+_test|conftest)\.py$/.test(path) ||
    /^(apps|packages)\/[^/]+\/(tests?|e2e)\//.test(path)
  );
}

// `git diff-tree --name-status -M` 출력 → [{ status, path, from? }]
export function parseNameStatus(raw) {
  return raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [code, a, b] = line.split('\t');
      const status = code[0];
      return status === 'R' || status === 'C'
        ? { status, from: a, path: b }
        : { status, path: a };
    });
}

// `diff-tree -z` 출력 — 따옴표 · 역슬래시 · 탭이 든 경로도 git 이 인용하지 않아 그대로 비교된다
export function parseNameStatusZ(raw) {
  const fields = raw.split('\0');
  const files = [];
  for (let i = 0; i < fields.length;) {
    const code = fields[i++];
    if (!code) continue;
    const status = code[0];
    if (status === 'R' || status === 'C') {
      files.push({ status, from: fields[i], path: fields[i + 1] });
      i += 2;
    } else {
      files.push({ status, path: fields[i] });
      i += 1;
    }
  }
  return files;
}

export function auditCommit(commit, files) {
  const result = {
    sha: commit.sha,
    subject: commit.subject,
    type: null,
    errors: [],
    warnings: [],
    skipped: false,
    skipReason: null,
  };
  const skip = (reason) => {
    result.skipped = true;
    result.skipReason = reason;
    return result;
  };
  const parents = commit.parents ?? [];
  // 머지 커밋 (back-merge 포함) — 내용은 각 부모 커밋에서 감사됨
  if (parents.length > 1) return skip('merge');
  // 저장소 첫 커밋 (템플릿 "Initial commit" 등)
  if (parents.length === 0) return skip('root');
  // release 커밋 = 버전 기록만 (package.json · VERSION). 다른 파일이 섞이면 일반 커밋으로 감사
  if (
    isReleaseCommit(commit.subject) &&
    files.length > 0 &&
    files.every((f) => RELEASE_FILE_RE.test(f.path))
  )
    return skip('release');

  // git 되돌리기 subject 는 parseCommit 이 type revert 로 본다 (release.mjs GIT_REVERT_RE)
  const parsed = parseCommit({ ...commit, body: commit.body ?? '' });
  result.type = parsed.type;
  if (!TYPES.has(parsed.type))
    result.errors.push(
      `subject 형식 위반 — "<type>(<scope>): <subject>" (type: ${[...TYPES].join('|')})`,
    );
  if (commit.subject.length > 72)
    result.warnings.push(`subject ${commit.subject.length}자 — 72자 이하 권장`);

  // docs / ci type 은 릴리스 · 배포 생략 대상 — 배포 산출물을 바꾸면(삭제 · rename 원본 포함) 그 변경이 배포에서 빠진다
  const deploy = files
    .flatMap((f) => (f.from ? [f.from, f.path] : [f.path]))
    .filter((p) => isDeployPath(p) && !isTestPath(p));
  if (NON_DEPLOY_TYPES.has(parsed.type) && deploy.length > 0)
    result.errors.push(
      `${parsed.type} type 커밋이 배포 산출물(${deploy[0]} 등)을 변경 — ${parsed.type} 은 릴리스/배포가 생략되므로 feat/fix/build 등으로`,
    );

  return result;
}

// GitHub pulls/N/files 응답 → parseNameStatus 와 같은 모양
const PULL_FILE_STATUS = {
  added: 'A',
  removed: 'D',
  modified: 'M',
  renamed: 'R',
  copied: 'C',
  changed: 'M',
  unchanged: 'M',
};
export function fromPullFiles(list) {
  return list.map((f) => {
    const status = PULL_FILE_STATUS[f.status] ?? 'M';
    return status === 'R' && f.previous_filename
      ? { status, path: f.filename, from: f.previous_filename }
      : { status, path: f.filename };
  });
}

// squash 머지하면 PR 제목이 기본 브랜치의 커밋 subject 가 된다 — 커밋과 같은 규칙으로 감사.
// GitHub 은 squash subject 끝에 ` (#N)` 을 붙인다 — 길이 검사도 그 결과로 해야 strict 모드가 머지 후에야 실패하지 않는다.
// ` +N` 은 머지 전에 다듬으라는 자동 제목의 표시 — 길이에서 빼고(봇 제목이 strict 로 실패하지 않게)
// 대신 남아 있는 동안 strict 와 무관한 알림(notices)을 낸다.
export function auditPrTitle(title, files, prNumber) {
  const suffix = / \+\d+$/.exec(title);
  const base = suffix ? title.slice(0, suffix.index) : title;
  const subject = prNumber ? `${base} (#${prNumber})` : base;
  const result = auditCommit(
    { sha: 'PR title', subject, body: '', parents: ['base'] },
    files,
  );
  const notices = suffix
    ? [
        `제목 끝 \`${suffix[0].trim()}\` 는 자동 제목의 표시 — 머지 전에 지우거나 다듬기 (그대로 squash 하면 이력에 남는다)`,
      ]
    : [];
  return { ...result, subject: title, notices };
}

// GitHub 이벤트 → git rev-list 인자
export function rangeFromEvent(eventName, event, defaultBranch) {
  if (eventName === 'pull_request' || eventName === 'pull_request_target') {
    const { base, head } = event.pull_request;
    return { range: `${base.sha}..${head.sha}` };
  }
  if (eventName === 'push') {
    const { before, after, ref } = event;
    if (before && !ZERO_SHA.test(before))
      return { range: `${before}..${after}`, fallback: after };
    // 새 브랜치: 다른 원격 브랜치 어디에도 없는 커밋만 (갈라진 지점 이후)
    const branch = (ref ?? '').replace(/^refs\/heads\//, '');
    if (defaultBranch && branch && branch !== defaultBranch)
      return { newBranch: branch, after };
    return { single: after };
  }
  return { single: 'HEAD' };
}

function cell(text) {
  return String(text ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\n/g, ' ');
}

export function renderSummary(results, { strict, repoUrl }) {
  const rows = results.map((r) => {
    const short = /^[0-9a-f]{7,}$/.test(r.sha) ? r.sha.slice(0, 7) : r.sha;
    const sha =
      repoUrl && /^[0-9a-f]{40}$/.test(r.sha)
        ? `[\`${short}\`](${repoUrl}/commit/${r.sha})`
        : short;
    const verdict = r.skipped
      ? `⏭️ skip (${r.skipReason ?? '-'})`
      : r.errors.length > 0 || (strict && r.warnings.length > 0)
        ? '❌'
        : r.warnings.length > 0
          ? '⚠️'
          : '✅';
    return `| ${sha} | ${cell(r.subject)} | ${cell(r.type ?? '—')} | ${verdict} |`;
  });
  const issues = results.flatMap((r) =>
    [
      ...r.errors.map((e) => `❌ ${e}`),
      ...r.warnings.map((w) => `⚠️ ${w}`),
    ].map(
      (m) =>
        `- \`${/^[0-9a-f]{7,}$/.test(r.sha) ? r.sha.slice(0, 7) : r.sha}\` ${m}`,
    ),
  );
  return [
    `## Commit audit${strict ? ' (strict)' : ''}`,
    '',
    '| commit | subject | type | result |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    ...(issues.length > 0 ? ['### Issues', '', ...issues, ''] : []),
  ].join('\n');
}

// ─── git / io ───────────────────────────────────────────────

// core.quotePath=false — 기본값이면 비 ASCII 경로(한글 파일명)가 "…\353…" 로 인용돼 경로 정규식을 빠져나간다
function git(...args) {
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
}

function tryGit(...args) {
  try {
    return git(...args);
  } catch {
    return null;
  }
}

function revList(spec) {
  if (spec.single) return [git('rev-parse', `${spec.single}^{commit}`)];
  if (spec.newBranch) {
    // 새 브랜치 첫 push: 자기 자신을 뺀 다른 원격 브랜치에서 도달 불가한 커밋만 = 이 브랜치 고유 커밋
    const own = `refs/remotes/origin/${spec.newBranch}`;
    const others = (
      tryGit('for-each-ref', '--format=%(refname)', 'refs/remotes/origin') ?? ''
    )
      .split('\n')
      .filter((r) => r && r !== own && r !== 'refs/remotes/origin/HEAD');
    if (others.length === 0)
      return [git('rev-parse', `${spec.after}^{commit}`)];
    spec = { range: [spec.after, '--not', ...others], fallback: spec.after };
  }
  const rangeArgs = Array.isArray(spec.range) ? spec.range : [spec.range];
  const raw = tryGit('rev-list', '--reverse', ...rangeArgs);
  if (raw === null) {
    const shown = rangeArgs.join(' ');
    if (!spec.fallback) throw new Error(`잘못된 범위: ${shown}`);
    console.log(
      `::notice::범위 ${escapeCommandData(shown)} 해석 불가 (force push 등) — 마지막 커밋만 감사`,
    );
    return [git('rev-parse', `${spec.fallback}^{commit}`)];
  }
  const shas = raw.split('\n').filter(Boolean);
  if (shas.length > MAX_COMMITS) {
    console.log(
      `::notice::커밋 ${shas.length}개 — 최근 ${MAX_COMMITS}개만 감사`,
    );
    return shas.slice(-MAX_COMMITS);
  }
  return shas;
}

function readCommit(sha) {
  const [, parents, subject, body] = git(
    'log',
    '-1',
    '--format=%H%x1f%P%x1f%s%x1f%b',
    sha,
  ).split('\x1f');
  return {
    sha,
    parents: parents ? parents.split(' ').filter(Boolean) : [],
    subject,
    body: body ?? '',
  };
}

function resolveSpec(args) {
  const i = (name) => args.indexOf(name);
  if (i('--range') >= 0) return { range: args[i('--range') + 1] };
  if (i('--sha') >= 0) return { single: args[i('--sha') + 1] };
  if (args.includes('--event')) {
    const { GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, DEFAULT_BRANCH } =
      process.env;
    if (!GITHUB_EVENT_PATH) throw new Error('GITHUB_EVENT_PATH 없음');
    const event = JSON.parse(readFileSync(GITHUB_EVENT_PATH, 'utf8'));
    return rangeFromEvent(
      GITHUB_EVENT_NAME,
      event,
      DEFAULT_BRANCH || event.repository?.default_branch,
    );
  }
  throw new Error(
    'usage: commit-audit.mjs --event | --range <a..b> | --sha <sha> | --pr-title <files.json>',
  );
}

function mainPrTitle(filesPath) {
  const title = process.env.PR_TITLE ?? '';
  const files = fromPullFiles(
    JSON.parse(readFileSync(filesPath, 'utf8')).flat(),
  );
  const strict = process.env.COMMIT_AUDIT_STRICT === 'true';
  const result = auditPrTitle(title, files, process.env.PR || undefined);
  for (const e of result.errors)
    console.log(`::error title=PR title::${escapeCommandData(e)}`);
  for (const n of result.notices)
    console.log(`::warning title=PR title::${escapeCommandData(n)}`);
  for (const w of result.warnings)
    console.log(
      `::${strict ? 'error' : 'warning'} title=PR title::${escapeCommandData(w)}`,
    );
  if (result.errors.length > 0 || (strict && result.warnings.length > 0))
    process.exit(1);
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--pr-title')) {
    mainPrTitle(args[args.indexOf('--pr-title') + 1]);
    return;
  }
  const spec = resolveSpec(args);
  const strict = process.env.COMMIT_AUDIT_STRICT === 'true';
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY } = process.env;
  const repoUrl =
    GITHUB_SERVER_URL && GITHUB_REPOSITORY
      ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}`
      : null;

  const results = revList(spec).map((sha) => {
    const commit = readCommit(sha);
    const files = parseNameStatusZ(
      git(
        'diff-tree',
        '-z',
        '--no-commit-id',
        '--name-status',
        '-r',
        '-M',
        '--root',
        sha,
      ),
    );
    return auditCommit(commit, files);
  });

  for (const r of results) {
    const short = /^[0-9a-f]{7,}$/.test(r.sha) ? r.sha.slice(0, 7) : r.sha;
    for (const e of r.errors)
      console.log(`::error title=commit ${short}::${escapeCommandData(e)}`);
    for (const w of r.warnings)
      console.log(
        `::${strict ? 'error' : 'warning'} title=commit ${short}::${escapeCommandData(w)}`,
      );
  }
  const summary = renderSummary(results, { strict, repoUrl });
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  else console.log(summary);

  const failed = results.some(
    (r) => r.errors.length > 0 || (strict && r.warnings.length > 0),
  );
  if (failed) process.exit(1);
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }
}
