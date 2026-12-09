#!/usr/bin/env node
// PR 본문의 커밋 목록 블록 자동 갱신 (pr-automation.yml).
//
// usage: node pr-body.mjs <commits.json> <body.md>  → 갱신된 본문을 stdout
//        node pr-body.mjs title <commits.json> <body.md> → 바꿀 PR 제목을 stdout (없으면 빈 출력, env PR_TITLE / HEAD_REF),
//          body.md 에 자동 제목 기록(<!-- pr-title: auto=… -->)을 반영 — 제목과 같은 edit 로 저장한다
//   commits.json = `gh api --paginate --slurp repos/{repo}/pulls/{n}/commits` (페이지 배열의 배열)
//   본문의 COMMITS_START ~ COMMITS_END 마커 사이만 교체. 마커 없으면 Changes / 변경 내용 섹션을 교체,
//   그 섹션도 없으면 본문 맨 앞에 블록 추가.
//   커밋 = conventional type 별 분류, 각 줄에 PR 커밋 탭 링크.
//   `경로.md` 표기 = head 커밋 고정 blob 링크로 변환 (linkifyMdPaths, env REPO_URL / HEAD_SHA).
//   "Why PR?" 체크박스 = 커밋 type 에 해당하는 항목 체크 (WHY_BOXES).
//   "# What is this PR?" 위에 붙은 텍스트(단일 커밋 PR 의 커밋 본문) = 헤딩 아래로 이동 (moveLeadingSummary).

import { readFileSync, writeFileSync } from 'node:fs';

import {
  isMainModule,
  isReleaseCommit,
  NON_DEPLOY_TYPES,
  parseCommit,
  renderNotes,
  TYPES,
} from './release.mjs';

export const COMMITS_START =
  '<!-- commits:start (auto-generated — overwritten on every push) -->';
// 마커 탐색 = 앞부분만 비교 → 이전 한국어 마커(`<!-- commits:start (자동 생성 …`)도 같은 블록으로 인식
export const COMMITS_END = '<!-- commits:end -->';

export function toCommits(pages) {
  return pages
    .flat()
    .filter((c) => (c.parents ?? []).length < 2)
    .map((c) => {
      const [subject, ...rest] = c.commit.message.split('\n');
      return {
        sha: c.sha,
        subject,
        body: rest.join('\n'),
        author: c.commit.author?.name ?? '',
      };
    });
}

export function renderCommitBlock(commits, prUrl) {
  const notes = renderNotes(commits, {
    repoUrl: null,
    previousTag: null,
    commitUrl: prUrl ? (sha) => `${prUrl}/commits/${sha}` : undefined,
  });
  // 릴리스 노트의 h3 를 PR 본문 계층(## 변경 내용 아래)에 맞춰 h4 로 내림
  const body = notes.replace(/^### /gm, '#### ').trimEnd();
  return `${COMMITS_START}\n**${commits.length} commit${commits.length === 1 ? '' : 's'}**\n\n${body}\n${COMMITS_END}`;
}

// 마커 유실 대비: 단일 커밋 PR 은 GitHub 가 본문을 커밋 메시지로 채워 템플릿 주석(마커)이 빠진다.
const CHANGES_HEADING_RE = /^## (?:Changes|변경 내용)[ \t]*$/m;

function replaceChangesSection(body, block) {
  const heading = CHANGES_HEADING_RE.exec(body);
  if (!heading) return null;
  const sectionStart = heading.index + heading[0].length;
  const next = body.slice(sectionStart).search(/^## /m);
  const rest = next === -1 ? '' : body.slice(sectionStart + next);
  return `${body.slice(0, sectionStart)}\n\n${block}\n${rest ? `\n${rest}` : ''}`;
}

export function upsertCommitBlock(prBody, block) {
  const body = prBody ?? '';
  const start = body.indexOf(COMMITS_START.slice(0, 20));
  const end = body.indexOf(COMMITS_END);
  if (start >= 0 && end > start) {
    const heading = CHANGES_HEADING_RE.exec(body);
    // 이전 버전이 본문 맨 앞에 붙인 블록 → Changes 섹션으로 이동
    if (heading && start < heading.index) {
      const stripped =
        `${body.slice(0, start)}${body.slice(end + COMMITS_END.length)}`.replace(
          /^\s+/,
          '',
        );
      return replaceChangesSection(stripped, block);
    }
    return `${body.slice(0, start)}${block}${body.slice(end + COMMITS_END.length)}`;
  }
  return (
    replaceChangesSection(body, block) ?? `${block}\n\n${body}`.trimEnd() + '\n'
  );
}

// 단일 커밋 PR: GitHub 가 커밋 본문(제목 다음 줄부터)을 템플릿 위에 채운다 → "# What is this PR?" 아래로 이동.
// 헤딩 직후 템플릿 가이드 주석(<!-- -->) 다음에 넣는다. 앞에 붙은 커밋 블록은 upsertCommitBlock 담당이라 건드리지 않음.
const WHAT_HEADING_RE = /^# What is this PR\?[ \t]*\r?$/m;

export function moveLeadingSummary(prBody) {
  const heading = WHAT_HEADING_RE.exec(prBody);
  if (!heading) return prBody;
  const leading = prBody.slice(0, heading.index).trim();
  if (!leading || leading.includes(COMMITS_START.slice(0, 20))) return prBody;
  const afterHeading = prBody.slice(heading.index + heading[0].length);
  const guide = /^(?:\s*<!--[\s\S]*?-->)*/.exec(afterHeading)[0];
  const rest = afterHeading.slice(guide.length).replace(/^\s+/, '');
  return `${heading[0]}${guide}\n\n${leading}\n${rest ? `\n${rest}` : ''}`;
}

// "Why PR?" 체크박스 (PR 템플릿) — 커밋 conventional type 에 해당하는 항목을 체크만 한다 (해제 X).
// 템플릿에 해당 줄이 없으면 변화 없음.
// [라벨 목록, 매칭] — 첫 라벨 = 현재 PR 템플릿(영문), 나머지 = 이전 한국어 템플릿 호환
export const WHY_BOXES = [
  [['New feature', '새로운 기능 추가'], (c) => c.type === 'feat'],
  [
    ['Refactoring', '리팩토링'],
    (c) => c.type === 'refactor' || c.type === 'perf',
  ],
  [['Bug fix', '버그 수정'], (c) => c.type === 'fix'],
  [['Documentation', '문서 수정'], (c) => c.type === 'docs'],
  [['Build', '빌드 부분'], (c) => c.type === 'build' || c.type === 'ci'],
  [['Code style', '코드 스타일 수정'], (c) => c.type === 'style'],
  [['Tests', '테스트 추가'], (c) => c.type === 'test'],
  [['UI', 'UI 수정'], (c) => c.scope === 'ui'],
];

export function checkWhyBoxes(prBody, commits) {
  const parsed = commits
    .filter((c) => !isReleaseCommit(c.subject))
    .map(parseCommit);
  const wanted = WHY_BOXES.filter(([, match]) => parsed.some(match)).flatMap(
    ([labels]) => labels,
  );
  const check = (text) =>
    text.replace(/^([-*] )\[ \]( (.+))$/gm, (line, bullet, rest, label) =>
      wanted.some((w) => label.trim().startsWith(w))
        ? `${bullet}[x]${rest}`
        : line,
    );
  // `## Why PR?` 헤딩이 있으면 그 섹션만 — Ship gate 같은 다른 체크박스를 건드리지 않는다.
  // 헤딩 없는 이전 한국어 템플릿은 본문 전체.
  const section = /^## Why PR\?[^\n]*\n[\s\S]*?(?=^## |(?![\s\S]))/m.exec(
    prBody,
  );
  if (!section) return check(prBody);
  const end = section.index + section[0].length;
  return prBody.slice(0, section.index) + check(section[0]) + prBody.slice(end);
}

// 본문의 `repo/상대/경로.md` (backtick) → head 커밋 고정 blob 링크 (PR 본문은 상대 경로 링크 미해석).
// 브랜치 링크는 머지 후 브랜치 삭제 시 깨지므로 sha 고정. 재실행 시 기존 링크의 sha 만 갱신.
// 코드 펜스 내부와 <id> 같은 placeholder 경로는 건드리지 않는다.
const MD_PATH = String.raw`[\w.-]+(?:/[\w.-]+)*\.md`;

export function linkifyMdPaths(prBody, repoUrl, ref) {
  if (!repoUrl || !ref) return prBody;
  const base = repoUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const linked = new RegExp(
    String.raw`\[\`(${MD_PATH})\`\]\(${base}/blob/[^/)\s]+/\1\)`,
    'g',
  );
  const bare = new RegExp(String.raw`(?<!\[)\`(${MD_PATH})\`(?!\]\()`, 'g');
  const link = (_, path) => `[\`${path}\`](${repoUrl}/blob/${ref}/${path})`;
  return prBody
    .split(/(^```[\s\S]*?^```)/m)
    .map((part, i) =>
      i % 2 === 1 ? part : part.replace(linked, link).replace(bare, link),
    )
    .join('');
}

// PR 제목 자동 관리: "<첫 커밋 제목> +<나머지 커밋 수>" (단일 커밋이면 접미사 없음).
// 사람이 직접 쓴 제목은 덮어쓰지 않는다 — 아래 경우만 자동 관리 대상으로 본다.
//   - `<PR 커밋 제목> +N` — 이전 자동 제목
//   - 첫 커밋 제목 그대로 — GitHub 단일 커밋 기본값 / 이전 단일 커밋 자동 제목
//   - GitHub 다중 커밋 기본값 = 브랜치명 변환 (`ci/261121_001-foo` → `Ci/261121 001 foo`)
export function branchDefaultTitle(headRef) {
  const t = (headRef ?? '').replace(/[-_]/g, ' ');
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// 대표 커밋 (Conventional Commits 형식인 커밋 중):
//   호환성을 깨는(`!` · BREAKING CHANGE) docs / ci 아닌 커밋 → docs / ci 아닌 커밋 → 아무 커밋 → 첫 커밋.
// squash-merge 시 제목이 머지 커밋 subject — `!` 가 빠지면 breaking-change 분류가 사라지고,
// type 이 docs / ci 면 릴리스 · 배포가 생략되므로 코드 커밋이 하나라도 있으면 그 type 이 오도록 한다.
// (git 되돌리기 subject 는 parseCommit 이 type revert 로 본다)
export function representativeCommit(commits) {
  const parsed = commits
    .map((c) => ({ c, p: parseCommit(c) }))
    .filter(({ p }) => TYPES.has(p.type));
  const deploy = parsed.filter(({ p }) => !NON_DEPLOY_TYPES.has(p.type));
  return (
    // 되돌리기 subject 는 `!` 를 달 수 없다 — 호환성 깨짐을 제목에 남길 수 있는 커밋을 먼저
    deploy.find(({ p }) => p.breaking && p.type !== 'revert')?.c ??
    deploy[0]?.c ??
    parsed[0]?.c ??
    commits[0]
  );
}

// GitHub PR 제목 상한 — 넘으면 edit 가 실패해 본문 갱신까지 막히므로 제목은 건드리지 않는다
const MAX_TITLE_LENGTH = 256;

// 제목에 쓸 커밋 subject — footer(BREAKING CHANGE:)로만 표시된 Conventional Commits 변경은 `!` 를 붙인다
// (squash 하면 footer 가 사라진다). 되돌리기 · 형식 밖 subject 는 그대로
const BANG_RE = /^\w+(?:\([^)]+\))?!:/;
function titleSubject(commit) {
  const parsed = parseCommit(commit);
  return parsed.breaking &&
    TYPES.has(parsed.type) &&
    parsed.type !== 'revert' &&
    !BANG_RE.test(commit.subject)
    ? commit.subject.replace(/^(\w+(?:\([^)]+\))?):/, '$1!:')
    : commit.subject;
}

export function autoTitle(commits) {
  if (commits.length === 0) return null;
  const extra = commits.length - 1;
  const title = `${titleSubject(representativeCommit(commits))}${extra > 0 ? ` +${extra}` : ''}`;
  return title.length > MAX_TITLE_LENGTH ? null : title;
}

// 본문 끝의 제목 관리 표시 — 본문 맨 끝에 한 줄씩 있는 것만 인식한다(본문 중간에 인용한 표시는 글로 둔다).
//   manual — 자동 관리를 끈다(사람이 직접 넣는다).
//   auto=<제목> — 자동화가 마지막으로 설정한 제목. 현재 제목이 이와 같을 때만 관리한다 → 사람이 고친 제목은
//   이벤트를 놓쳐도(취소된 실행 등) 기록과 달라 유지된다.
export const TITLE_MANUAL_MARK = '<!-- pr-title: manual -->';
const TITLE_MARK_LINE_RE = /^<!-- pr-title: (?:manual|auto=[^\s>]*) -->$/;
const TITLE_AUTO_RE = /^<!-- pr-title: auto=([^\s>]*) -->$/;

// 끝에서부터 빈 줄 · 표시 줄만 걷는다
function splitTitleMarks(body) {
  const lines = body.split('\n');
  const marks = [];
  let end = lines.length;
  while (end > 0) {
    const line = lines[end - 1].replace(/\r$/, '').trim();
    if (line === '') end -= 1;
    else if (TITLE_MARK_LINE_RE.test(line)) {
      if (!marks.includes(line)) marks.unshift(line);
      end -= 1;
    } else break;
  }
  return { rest: lines.slice(0, end).join('\n'), marks };
}

export function recordedAutoTitle(body) {
  for (const mark of splitTitleMarks(body ?? '').marks) {
    const match = TITLE_AUTO_RE.exec(mark);
    if (!match) continue;
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return null;
    }
  }
  return null;
}

function joinTitleMarks(body, marks) {
  const trimmed = body.replace(/\s*$/, '');
  if (marks.length === 0) return `${trimmed}\n`;
  return `${trimmed ? `${trimmed}\n\n` : ''}${marks.join('\n')}\n`;
}

// 끝이 아닌 곳에 한 줄로 남은 이전 auto 기록(그 아래에 글을 덧붙인 경우) — 새 기록을 쓸 때 지운다.
// 코드 펜스 안의 예시는 글이므로 둔다
const STALE_AUTO_LINE_RE = /^<!-- pr-title: auto=[^\s>]* -->[ \t]*\r?$/;
// CRLF 본문(웹 편집)도 같은 규칙 — 줄 끝 \r 은 info 로 보지 않는다
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})([^\r]*)\r?$/;

function dropStaleAutoLines(body) {
  let fence = null;
  return body
    .split('\n')
    .filter((line) => {
      const open = FENCE_LINE_RE.exec(line);
      // backtick 펜스의 info 에는 backtick 이 올 수 없다 — "```x```" 는 인라인 코드
      if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
        if (fence === null) fence = open[1];
        // 닫는 펜스: 같은 문자 · 같거나 긴 길이 · info 없음 (CommonMark)
        else if (
          open[1][0] === fence[0] &&
          open[1].length >= fence.length &&
          open[2].trim() === ''
        )
          fence = null;
        return true;
      }
      return fence !== null || !STALE_AUTO_LINE_RE.test(line);
    })
    .join('\n');
}

function setAutoTitleMark(body, title) {
  const split = splitTitleMarks(body);
  const rest = dropStaleAutoLines(split.rest);
  const { marks } = split;
  const mark = `<!-- pr-title: auto=${encodeURIComponent(title)} -->`;
  return joinTitleMarks(rest, [
    ...marks.filter((m) => !TITLE_AUTO_RE.test(m)),
    mark,
  ]);
}

function isManagedTitle(currentTitle, commits, headRef, body) {
  if (splitTitleMarks(body).marks.includes(TITLE_MANUAL_MARK)) return false;
  const recorded = recordedAutoTitle(body);
  if (recorded !== null) return currentTitle === recorded;
  // 기록이 없는 첫 실행: GitHub 기본 제목 · 이전 자동 제목 형태만 관리 대상.
  // 접미사 없는 제목은 단일 커밋 PR 의 커밋 제목(GitHub 기본값)일 때만 — 커밋이 여럿이면 사람이 +N 을 지운 것이다
  // (기록이 지워진 뒤에도 사람이 다듬은 제목을 되돌리지 않게)
  const suffixed = / \+\d+$/.test(currentTitle);
  const base = currentTitle.replace(/ \+\d+$/, '');
  // 자동 제목은 `!` 를 붙였을 수 있다 — 커밋 subject 와 제목용 subject 둘 다 비교
  const isCommitSubject = (c, text) =>
    c.subject === text || titleSubject(c) === text;
  return (
    (suffixed
      ? commits.some((c) => isCommitSubject(c, base))
      : commits.length === 1 && isCommitSubject(commits[0], currentTitle)) ||
    currentTitle.toLowerCase() === branchDefaultTitle(headRef).toLowerCase()
  );
}

/** 제목 갱신 계획: 바꿀 제목(없으면 null)과 auto 기록을 반영한 본문. */
export function planTitle(currentTitle, commits, headRef, body = '') {
  const next = autoTitle(commits);
  if (!next || !isManagedTitle(currentTitle, commits, headRef, body))
    return { title: null, body };
  return {
    title: currentTitle === next ? null : next,
    body: setAutoTitleMark(body, next),
  };
}

export function nextTitle(currentTitle, commits, headRef, body = '') {
  return planTitle(currentTitle, commits, headRef, body).title;
}

// title <commits.json> <body.md>: 바꿀 제목을 출력하고, body.md 에 auto 기록을 반영한다(제목과 같은 edit 로 저장).
function mainTitle(commitsFile, bodyFile) {
  const commits = toCommits(JSON.parse(readFileSync(commitsFile, 'utf8')));
  const body = readFileSync(bodyFile, 'utf8');
  const plan = planTitle(
    process.env.PR_TITLE ?? '',
    commits,
    process.env.HEAD_REF ?? '',
    body,
  );
  if (plan.body !== body) writeFileSync(bodyFile, plan.body);
  process.stdout.write(plan.title ?? '');
}

/** 본문 갱신: 커밋 목록 · 요약 위치 · Why 체크 · md 링크. 제목 표시는 섹션 재구성과 무관하게 끝에 유지. */
export function updateBody(prBody, commits, { prUrl, repoUrl, headSha } = {}) {
  const { rest, marks } = splitTitleMarks(prBody ?? '');
  const body = moveLeadingSummary(
    upsertCommitBlock(rest, renderCommitBlock(commits, prUrl ?? null)),
  );
  return joinTitleMarks(
    linkifyMdPaths(
      checkWhyBoxes(body, commits),
      repoUrl ?? null,
      headSha ?? null,
    ),
    marks,
  );
}

function main() {
  if (process.argv[2] === 'title') {
    if (!process.argv[3] || !process.argv[4])
      throw new Error('usage: pr-body.mjs title <commits.json> <body.md>');
    mainTitle(process.argv[3], process.argv[4]);
    return;
  }
  const [commitsFile, bodyFile] = process.argv.slice(2);
  if (!commitsFile || !bodyFile)
    throw new Error('usage: pr-body.mjs <commits.json> <body.md>');
  const commits = toCommits(JSON.parse(readFileSync(commitsFile, 'utf8')));
  process.stdout.write(
    updateBody(readFileSync(bodyFile, 'utf8'), commits, {
      prUrl: process.env.PR_URL || null,
      repoUrl: process.env.REPO_URL || null,
      headSha: process.env.HEAD_SHA || null,
    }),
  );
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }
}
