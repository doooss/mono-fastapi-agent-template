// node --test .github/scripts/*.test.mjs
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  COMMITS_END,
  COMMITS_START,
  renderCommitBlock,
  toCommits,
  upsertCommitBlock,
  checkWhyBoxes,
  linkifyMdPaths,
  nextTitle,
  planTitle,
  updateBody,
  recordedAutoTitle,
  TITLE_MANUAL_MARK,
  branchDefaultTitle,
  moveLeadingSummary,
} from './pr-body.mjs';

const apiCommit = (sha, message, parents = 1) => ({
  sha,
  parents: Array.from({ length: parents }, () => ({ sha: 'p' })),
  commit: { message, author: { name: 'x' } },
});

describe('toCommits', () => {
  it('flattens pages, drops merge commits and splits subject/body', () => {
    const commits = toCommits([
      [apiCommit('a1', 'feat(places): add x\n\nbody')],
      [apiCommit('b2', 'Merge branch develop', 2)],
    ]);
    assert.deepEqual(commits, [
      {
        sha: 'a1',
        subject: 'feat(places): add x',
        body: '\nbody',
        author: 'x',
      },
    ]);
  });
});

describe('renderCommitBlock', () => {
  it('links each commit to the PR commits tab', () => {
    const block = renderCommitBlock(
      [{ sha: 'abcdef1234', subject: 'fix(auth): y', body: '', author: 'x' }],
      'https://github.com/o/r/pull/7',
    );
    assert.match(
      block,
      /#### 🐛 Bug Fixes\n- \*\*auth\*\*: y \(\[`abcdef1`\]\(https:\/\/github\.com\/o\/r\/pull\/7\/commits\/abcdef1234\)\)/,
    );
    assert.ok(block.startsWith(COMMITS_START));
    assert.ok(block.endsWith(COMMITS_END));
  });
});

describe('upsertCommitBlock', () => {
  it('replaces only the marker block', () => {
    const body = `## 변경 내용\n${COMMITS_START}\nold\n${COMMITS_END}\n\n- 수동 메모\n`;
    const next = upsertCommitBlock(
      body,
      `${COMMITS_START}\nnew\n${COMMITS_END}`,
    );
    assert.equal(
      next,
      `## 변경 내용\n${COMMITS_START}\nnew\n${COMMITS_END}\n\n- 수동 메모\n`,
    );
  });

  it('prepends the block when markers are missing', () => {
    const next = upsertCommitBlock(
      'hand written',
      `${COMMITS_START}\nnew\n${COMMITS_END}`,
    );
    assert.equal(
      next,
      `${COMMITS_START}\nnew\n${COMMITS_END}\n\nhand written\n`,
    );
  });
});

describe('upsertCommitBlock — marker 유실', () => {
  const block = `${COMMITS_START}\nnew\n${COMMITS_END}`;

  it('fills the Changes section when markers are missing', () => {
    const body =
      '# What\n\nsummary\n\n## Changes\n\nci: x\n\n## Checklist\n\n- [ ] a\n';
    assert.equal(
      upsertCommitBlock(body, block),
      `# What\n\nsummary\n\n## Changes\n\n${block}\n\n## Checklist\n\n- [ ] a\n`,
    );
  });

  it('fills a trailing 변경 내용 section', () => {
    assert.equal(
      upsertCommitBlock('## 변경 내용\n\n- 손으로\n', block),
      `## 변경 내용\n\n${block}\n`,
    );
  });

  it('moves a block prepended above the Changes heading into the section', () => {
    const body = `${block}\n\n# What\n\n## Changes\n\nci: x\n\n## Checklist\n`;
    assert.equal(
      upsertCommitBlock(body, block),
      `# What\n\n## Changes\n\n${block}\n\n## Checklist\n`,
    );
  });

  it('is idempotent once placed in the section', () => {
    const once = upsertCommitBlock('## Changes\n\nx\n\n## Checklist\n', block);
    assert.equal(upsertCommitBlock(once, block), once);
  });
});

describe('moveLeadingSummary', () => {
  const guide = '<!-- 제목 가이드 -->\n<!-- 요약 가이드 -->';
  const template = `# What is this PR?\n\n${guide}\n\n## Links\n\n- a\n`;

  it('moves the commit body above the heading to below the template guide', () => {
    assert.equal(
      moveLeadingSummary(`본문 1\n\nCloses #12\n\n${template}`),
      `# What is this PR?\n\n${guide}\n\n본문 1\n\nCloses #12\n\n## Links\n\n- a\n`,
    );
  });

  it('inserts right below the heading when the guide comments are gone', () => {
    assert.equal(
      moveLeadingSummary('요약\n\n# What is this PR?\n\n## Links\n'),
      '# What is this PR?\n\n요약\n\n## Links\n',
    );
  });

  it('is idempotent and leaves bodies without leading text untouched', () => {
    const once = moveLeadingSummary(`요약\n\n${template}`);
    assert.equal(moveLeadingSummary(once), once);
    assert.equal(moveLeadingSummary(template), template);
  });

  it('leaves bodies without the heading or with a prepended commit block untouched', () => {
    assert.equal(
      moveLeadingSummary('요약\n\n## Changes\n'),
      '요약\n\n## Changes\n',
    );
    const prepended = `${COMMITS_START}\nnew\n${COMMITS_END}\n\n${template}`;
    assert.equal(moveLeadingSummary(prepended), prepended);
  });
});

describe('checkWhyBoxes —', () => {
  const why = [
    '## Why PR?',
    '',
    '- [ ] New feature',
    '- [ ] Refactoring',
    '- [ ] Bug fix',
    '- [ ] Documentation',
    '- [ ] Build · package manager · dependency update',
    '- [ ] Code style (prettier)',
    '- [ ] Tests',
    '- [ ] UI',
    '',
    '## Checklist',
    '',
    '- [ ] local code lint 검사를 진행하셨나요?',
  ].join('\n');
  const c = (subject) => ({ sha: 's', subject, body: '', author: 'x' });

  it('checks boxes matching commit types and leaves the rest', () => {
    const next = checkWhyBoxes(why, [
      c('feat(web): a'),
      c('ci: b'),
      c('fix(ui): c'),
      c('chore(release): v1.0.0'),
    ]);
    assert.match(next, /- \[x\] New feature/);
    assert.match(next, /- \[x\] Build/);
    assert.match(next, /- \[x\] Bug fix/);
    assert.match(next, /- \[x\] UI$/m);
    assert.match(next, /- \[ \] Refactoring/);
    assert.match(next, /- \[ \] local code lint/);
  });

  it('only touches the Why PR? section when the template has one', () => {
    const body = [
      why,
      '',
      '## Ship gate',
      '',
      '- [ ] UI verified in the running app',
      '- [ ] Tests for the store still TODO',
    ].join('\n');
    const next = checkWhyBoxes(body, [c('fix(ui): a'), c('test: b')]);
    assert.match(next, /- \[x\] UI$/m);
    assert.match(next, /- \[x\] Tests$/m);
    assert.match(next, /- \[ \] UI verified/);
    assert.match(next, /- \[ \] Tests for the store/);
  });

  it('never unchecks manual checks', () => {
    const manual = why.replace('- [ ] Documentation', '- [x] Documentation');
    assert.match(
      checkWhyBoxes(manual, [c('feat: a')]),
      /- \[x\] Documentation/,
    );
  });

  it('still checks boxes of the legacy Korean template', () => {
    const legacy = '- [ ] 새로운 기능 추가\n- [ ] 버그 수정\n- [ ] UI 수정\n';
    assert.equal(
      checkWhyBoxes(legacy, [c('feat(ui): a')]),
      '- [x] 새로운 기능 추가\n- [ ] 버그 수정\n- [x] UI 수정\n',
    );
  });

  it('finds the block under the legacy Korean marker', () => {
    const legacy =
      '## Changes\n\n<!-- commits:start (자동 생성 — 이 블록은 push 마다 덮어씀) -->\nold\n<!-- commits:end -->\n';
    const block = `${COMMITS_START}\nnew\n${COMMITS_END}`;
    assert.equal(upsertCommitBlock(legacy, block), `## Changes\n\n${block}\n`);
  });

  it('is a no-op without matching lines (BE template)', () => {
    const be = '## 변경 내용\n\n## 테스트\n\n- [ ] `pnpm lint` clean\n';
    assert.equal(checkWhyBoxes(be, [c('feat: a'), c('test: b')]), be);
  });
});

describe('linkifyMdPaths', () => {
  const repo = 'https://github.com/o/r';
  const url = (ref, path) => `[\`${path}\`](${repo}/blob/${ref}/${path})`;

  it('links backticked md paths to the head commit', () => {
    assert.equal(
      linkifyMdPaths('- `docs/a/b.md` 참고\n', repo, 'sha1'),
      `- ${url('sha1', 'docs/a/b.md')} 참고\n`,
    );
  });

  it('refreshes the ref of an existing link on the next push', () => {
    const once = linkifyMdPaths('`docs/x.md`', repo, 'sha1');
    assert.equal(linkifyMdPaths(once, repo, 'sha2'), url('sha2', 'docs/x.md'));
  });

  it('leaves placeholders, non-md paths and code fences untouched', () => {
    const body =
      '`docs/<area>/<page>.md` `deploy/x.sh`\n```\n`docs/x.md`\n```\n';
    assert.equal(linkifyMdPaths(body, repo, 'sha1'), body);
  });

  it('is a no-op without repo url or ref', () => {
    assert.equal(linkifyMdPaths('`docs/x.md`', null, null), '`docs/x.md`');
  });
});

describe('nextTitle', () => {
  const c = (subject) => ({ sha: subject, subject, body: '', author: 'x' });
  const commits = [c('ci(deploy): skip docs'), c('chore(github): drop ui')];

  it('uses the first deploy-relevant commit subject plus the remaining count', () => {
    assert.equal(nextTitle('B', commits, 'b'), 'chore(github): drop ui +1');
  });

  it('keeps docs/ci type only when every commit is docs/ci', () => {
    assert.equal(nextTitle('b', [c('docs: a'), c('ci: b')], 'b'), 'docs: a +1');
  });

  it('puts the code commit type first so squash-merge does not skip release', () => {
    assert.equal(
      nextTitle(
        'Some branch',
        [c('docs(spec): draft'), c('feat(api): implement')],
        'some-branch',
      ),
      'feat(api): implement +1',
    );
  });

  it('replaces the GitHub branch-derived default title', () => {
    const ref = 'ci/261121_001-skip-docs-only-deploy';
    assert.equal(
      branchDefaultTitle(ref),
      'Ci/261121 001 skip docs only deploy',
    );
    assert.equal(
      nextTitle('Ci/261121 001 skip docs only deploy', commits, ref),
      'chore(github): drop ui +1',
    );
  });

  it('updates the count of a previously generated title', () => {
    const three = [...commits, c('fix: z')];
    assert.equal(
      nextTitle('chore(github): drop ui +1', three, 'b'),
      'chore(github): drop ui +2',
    );
  });

  it('keeps a hand-written title and returns null when unchanged', () => {
    assert.equal(nextTitle('ci: release pipeline', commits, 'b'), null);
    assert.equal(nextTitle('chore(github): drop ui +1', commits, 'b'), null);
  });

  it('never touches a title when the body opts out with the manual marker', () => {
    const cs = [c('feat: add login'), c('test: add tests')];
    const body = `## Why PR?\n\n${TITLE_MANUAL_MARK}\n`;
    assert.equal(nextTitle('B', cs, 'b', body), null);
    assert.equal(nextTitle('B', cs, 'b', '## Why PR?\n'), 'feat: add login +1');
  });

  it('records the title it set and later manages only while the title still equals it', () => {
    const cs = [c('feat: a'), c('fix: b')];
    const first = planTitle('B', cs, 'b', '## Why PR?\n');
    assert.equal(first.title, 'feat: a +1');
    assert.equal(recordedAutoTitle(first.body), 'feat: a +1');

    // 사람이 +N 을 지움 — 이벤트를 놓쳐도(취소된 실행) 기록과 다르므로 되돌리지 않는다
    const edited = planTitle('feat: a', [...cs, c('test: c')], 'b', first.body);
    assert.equal(edited.title, null);
    assert.equal(edited.body, first.body);

    // 그대로 두면 계속 갱신
    const more = planTitle(
      'feat: a +1',
      [...cs, c('test: c')],
      'b',
      first.body,
    );
    assert.equal(more.title, 'feat: a +2');
    assert.equal(recordedAutoTitle(more.body), 'feat: a +2');
  });

  it('records the current title when it already matches, so later edits are detected', () => {
    const plan = planTitle('feat: x', [c('feat: x')], 'b', 'body\n');
    assert.equal(plan.title, null);
    assert.equal(recordedAutoTitle(plan.body), 'feat: x');
  });

  it('round-trips titles that contain comment-breaking text', () => {
    const cs = [c('feat: a --> b %20 <!--')];
    const plan = planTitle('feat: a --> b %20 <!--', cs, 'b', '');
    assert.equal(recordedAutoTitle(plan.body), 'feat: a --> b %20 <!--');
    assert.equal((plan.body.match(/-->/g) ?? []).length, 1);
  });

  it('ignores markers quoted in the text — only the trailing mark block counts', () => {
    const cs = [c('feat: a'), c('fix: b')];
    const quoted =
      'Docs: put `<!-- pr-title: manual -->` in the body\n\n' +
      'e.g. `<!-- pr-title: auto=… -->`\n';
    assert.equal(nextTitle('feat: a +3', cs, 'b', quoted), 'feat: a +1');
    const next = updateBody(quoted, cs, {});
    assert.ok(next.includes('put `<!-- pr-title: manual -->` in the body'));
    assert.ok(next.includes('`<!-- pr-title: auto=… -->`'));
    // 끝에 붙은 표시는 인식
    assert.equal(
      nextTitle('feat: a +3', cs, 'b', `${quoted}\n${TITLE_MANUAL_MARK}\n`),
      null,
    );
  });

  it('leaves the title alone when the auto title would exceed GitHub limits', () => {
    const long = c(`feat: ${'x'.repeat(260)}`);
    assert.equal(nextTitle('b', [long], 'b'), null);
  });

  it('prefers conventional commits, and a breaking one among them', () => {
    assert.equal(nextTitle('b', [c('WIP'), c('feat: x')], 'b'), 'feat: x +1');
    const footer = { ...c('WIP'), body: 'BREAKING CHANGE: y' };
    assert.equal(nextTitle('b', [footer, c('feat: x')], 'b'), 'feat: x +1');
  });

  it('treats a git revert as a deploy commit so its own title audit passes', () => {
    assert.equal(
      nextTitle(
        'B',
        [c('Revert "feat: add login"'), c('docs: note the revert')],
        'b',
      ),
      'Revert "feat: add login" +1',
    );
  });

  it('adds `!` when the breaking change is only in the footer', () => {
    const footer = {
      ...c('feat(api): drop v1'),
      body: 'BREAKING CHANGE: v1 gone',
    };
    assert.equal(
      nextTitle('B', [c('fix: a'), footer], 'b'),
      'feat(api)!: drop v1 +1',
    );
  });

  it('keeps managing a title whose `!` was added for a footer after its record moved off the end', () => {
    const footer = { ...c('feat: x'), body: 'BREAKING CHANGE: y' };
    const cs = [footer, c('fix: b')];
    const first = planTitle('B', cs, 'b', 'body\n');
    assert.equal(first.title, 'feat!: x +1');
    const appended = `${first.body}note below\n`;
    assert.equal(
      nextTitle('feat!: x +1', [...cs, c('test: c')], 'b', appended),
      'feat!: x +2',
    );
    // 단일 커밋: 기록 없이도 `!` 붙은 자동 제목은 관리 대상
    assert.equal(nextTitle('feat!: x', [footer, c('fix: b')], 'b'), null);
    assert.equal(
      nextTitle('feat!: x', [footer], 'b', ''),
      null, // 이미 같음
    );
  });

  it('does not add `!` to a non-conventional subject', () => {
    const wip = { ...c('WIP: thing'), body: 'BREAKING CHANGE: y' };
    assert.equal(nextTitle('B', [wip], 'b'), 'WIP: thing');
  });

  it('does not let a revert hide a breaking change that can carry `!`', () => {
    const revert = { ...c('Revert "feat: x"'), body: 'BREAKING CHANGE: z' };
    assert.equal(nextTitle('B', [revert, c('feat!: y')], 'b'), 'feat!: y +1');
  });

  it('keeps auto-mark examples inside fences of a CRLF body', () => {
    const body =
      'ex:\r\n\r\n```\r\n<!-- pr-title: auto=feat%3A%20x -->\r\n```\r\n\r\nmore\r\n';
    const plan = planTitle('B', [c('feat: a')], 'b', body);
    assert.ok(plan.body.includes('```\r\n<!-- pr-title: auto=feat%3A%20x -->'));
  });

  it('does not open a fence on an inline code span line', () => {
    const body = '```x``` here\n<!-- pr-title: auto=feat%3A%20old -->\nmore\n';
    const plan = planTitle('B', [c('feat: a')], 'b', body);
    assert.ok(!plan.body.includes('auto=feat%3A%20old'));
  });

  it('treats a tilde fence with backticks in its info as a fence, closed by trailing-space CRLF', () => {
    const body =
      '~~~ a`b\r\n<!-- pr-title: auto=feat%3A%20x -->\r\n~~~  \r\n<!-- pr-title: auto=feat%3A%20old -->\r\nz\r\n';
    const plan = planTitle('B', [c('feat: a')], 'b', body);
    assert.ok(plan.body.includes('auto=feat%3A%20x'));
    assert.ok(!plan.body.includes('auto=feat%3A%20old'));
  });

  it('does not close a fence on a line that has an info string', () => {
    const body =
      'ex:\n\n```\n```js\n<!-- pr-title: auto=feat%3A%20x -->\n```\n\nmore\n';
    const plan = planTitle('B', [c('feat: a')], 'b', body);
    assert.ok(plan.body.includes('```js\n<!-- pr-title: auto=feat%3A%20x -->'));
  });

  it('leaves auto-mark examples inside code fences alone', () => {
    const cs = [c('feat: a')];
    const body =
      'how it works:\n\n```\n<!-- pr-title: auto=feat%3A%20x -->\n```\n\nmore\n';
    const plan = planTitle('B', cs, 'b', body);
    assert.ok(
      plan.body.includes('```\n<!-- pr-title: auto=feat%3A%20x -->\n```'),
    );
  });

  it('removes stale auto marks left in the body when text was added below them', () => {
    const cs = [c('feat: a'), c('fix: b')];
    const first = planTitle('B', cs, 'b', 'body\n');
    const appended = `${first.body}more text\n`;
    const next = planTitle('feat: a +1', [...cs, c('test: c')], 'b', appended);
    // 끝 줄이 아니면 기록으로 보지 않음 → 기록 없는 첫 실행처럼 판단 (+N 접미사 → 관리)
    assert.equal(next.title, 'feat: a +2');
    assert.equal((next.body.match(/pr-title: auto=/g) ?? []).length, 1);
  });

  it('puts a breaking commit first so the title keeps the `!`', () => {
    assert.equal(
      nextTitle('b', [c('feat: a'), c('feat(api)!: remove v1')], 'b'),
      'feat(api)!: remove v1 +1',
    );
  });

  it('keeps a hand-picked later commit subject as the title', () => {
    const cs = [c('docs: readme'), c('feat: x'), c('fix: y')];
    assert.equal(nextTitle('fix: y', cs, 'b'), null);
    // 이전 자동 제목(+N)은 계속 관리
    assert.equal(nextTitle('feat: x +1', cs, 'b'), 'feat: x +2');
    // 커밋이 여럿인데 접미사 없는 첫 커밋 제목 = 사람이 +N 을 지운 것 (GitHub 기본값은 단일 커밋일 때만)
    assert.equal(nextTitle('docs: readme', cs, 'b'), null);
    assert.equal(nextTitle('docs: readme', [cs[0]], 'b'), null);
    assert.equal(nextTitle('docs: x', [c('docs: x')], 'b'), null);
    assert.equal(nextTitle('fix: old', [c('fix: new')], 'b'), null);
  });

  it('omits the suffix for a single commit', () => {
    assert.equal(
      nextTitle('Some branch', [c('feat: x')], 'some-branch'),
      'feat: x',
    );
  });
});

describe('updateBody', () => {
  const c = (subject) => ({ sha: subject, subject, body: '', author: 'x' });

  it('keeps title markers when the Changes section is rebuilt to the end of the body', () => {
    const body =
      '# What is this PR?\n\nx\n\n## Changes\n\nold list\n\n<!-- pr-title: auto=feat%3A%20a -->\n';
    const next = updateBody(body, [c('feat: a')], {});
    assert.equal(recordedAutoTitle(next), 'feat: a');
    assert.ok(!next.includes('old list'));
  });

  it('ends with exactly one newline and is stable when re-run', () => {
    const once = updateBody('## Changes\n\n\n\n', [c('feat: a')], {});
    assert.ok(once.endsWith('\n') && !once.endsWith('\n\n'));
    assert.equal(updateBody(once, [c('feat: a')], {}), once);
  });
});
