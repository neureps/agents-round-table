import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMaintenance } from '../public/views/render-maintenance.js';

const buttons = html => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(match => match[1]);

test('initial card: two read-only buttons, nothing that updates or restarts', () => {
  const html = renderMaintenance();
  assert.deepEqual(buttons(html), ['새 버전 확인', '로그 보기']);
  assert.equal(/당기기|pull|재시작|업데이트 실행|지금 업데이트/.test(buttons(html).join(' ')), false);
  assert.match(html, /data-mt-error[^>]* hidden/);
});

test('update states: current, behind (count known or not, copyable command, terminal notice), ahead, unknown with the reason', () => {
  const current = renderMaintenance({ update: { state: 'current', current: 'abc1234', checkedAt: 0 } });
  assert.match(current, /최신/);
  assert.equal(current.includes('data-mt-copy'), false);
  const command = 'scripts/roundtable-update.sh COMMIT_HASH';
  const counted = renderMaintenance({ update: { state: 'behind', current: 'abc1234', latest: 'def5678', behind: 3, command } });
  assert.match(counted, /3개 커밋 뒤처져/);
  assert.ok(counted.includes('<code>scripts/roundtable-update.sh COMMIT_HASH</code>'), 'the command is shown exactly as it must be typed');
  assert.ok(counted.includes('data-mt-copy="scripts/roundtable-update.sh COMMIT_HASH"'), 'the copy button carries the placeholder form');
  assert.match(counted, /최신: <code>def5678<\/code>/, 'the latest hash is a separate line, not part of the command');
  assert.match(counted, /갱신하기 전에 바뀐 내용을 확인하세요\. 최신 커밋이 항상 안정적인 것은 아닙니다\./);
  assert.equal(counted.includes('roundtable-update.sh def5678'), false);
  assert.match(counted, /화면에서 업데이트하지 않습니다/);
  assert.match(counted, /Mac 전용입니다\(roundtable-up\/down으로 띄운 앱\)\. WSL·Linux는 .*systemctl --user restart &lt;서비스&gt;를 직접/);
  assert.match(renderMaintenance({ update: { state: 'behind', current: 'a', latest: 'b', behind: null, command: 'x' } }), /새 커밋이 있습니다/);
  assert.match(renderMaintenance({ update: { state: 'ahead', current: 'abc1234' } }), /앞서 있습니다/);
  const unknown = renderMaintenance({ update: { state: 'unknown', reason: '원격 저장소에 연결하지 못해 확인하지 못했습니다' } });
  assert.match(unknown, /확인 못 함/);
  assert.match(unknown, /연결하지 못해/);
  assert.equal(unknown.includes('data-mt-copy'), false, 'no command when the state is unknown');
});

test('log view: lines are escaped, the missing-file hint is shown, close and re-read buttons appear only with a log', () => {
  const shown = renderMaintenance({ logs: { exists: true, lines: ['<img src=x onerror=alert(1)>', 'GET /api/state'], truncated: true } });
  assert.equal(shown.includes('<img'), false);
  assert.match(shown, /&lt;img/);
  assert.match(shown, /마지막 2줄\(앞부분은 생략\)/);
  assert.deepEqual(buttons(shown), ['새 버전 확인', '다시 읽기', '닫기']);
  const missing = renderMaintenance({ logs: { exists: false, lines: [], hint: '로그 파일 없음(systemd면 journalctl --user -u <서비스>로 보세요)' } });
  assert.match(missing, /로그 파일 없음\(systemd면 journalctl --user -u &lt;서비스&gt;로 보세요\)/);
  assert.match(renderMaintenance({ logs: { exists: true, lines: [], truncated: false } }), /로그가 비어 있습니다/);
});

test('busy and error: the pressed button is disabled and an error is shown in the alert line', () => {
  assert.match(renderMaintenance({ busy: 'check' }), /data-mt="check" disabled>확인하는 중/);
  const failed = renderMaintenance({ error: '<b>실패</b>' });
  assert.match(failed, /role="alert">&lt;b&gt;실패&lt;\/b&gt;</);
  assert.equal(/data-mt-error[^>]* hidden/.test(failed), false);
});

test('the release line: same commit is "최신", a different one is "업데이트 가능" with the copyable command, none and unknown are hints, and it is escaped', () => {
  const base = { state: 'current', current: '968a6cb' };
  const current = renderMaintenance({ update: { ...base, release: { state: 'current', short: '968a6cb' } } });
  assert.match(current, /release: <code>968a6cb<\/code> · 운영: <code>968a6cb<\/code> → <span class="badge success">최신<\/span>/);
  const behind = renderMaintenance({ update: { ...base, release: { state: 'behind', short: 'a3cfbf0', command: 'scripts/roundtable-update.sh release' } } });
  assert.match(behind, /release: <code>a3cfbf0<\/code> · 운영: <code>968a6cb<\/code> → <span class="badge warning">업데이트 가능<\/span>/);
  assert.match(behind, /data-mt-copy="scripts\/roundtable-update\.sh release"/);
  assert.match(renderMaintenance({ update: { ...base, release: { state: 'none' } } }), /release 태그가 아직 없습니다/);
  assert.match(renderMaintenance({ update: { ...base, release: { state: 'unknown' } } }), /release 태그를 확인하지 못했습니다/);
  assert.equal(renderMaintenance({ update: { ...base } }).includes('release'), false, 'an older answer without the field shows no line');
  const dead = { state: 'unknown', reason: 'x', release: { state: 'behind', short: 'a', command: 'c' } };
  assert.equal(renderMaintenance({ update: dead }).includes('release:'), false);
  const hostile = renderMaintenance({ update: { ...base, release: { state: 'behind', short: '<b>x</b>', command: '"><i>' } } });
  assert.equal(/<b>x<\/b>|<i>/.test(hostile), false);
});
