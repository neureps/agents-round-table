import test from 'node:test';
import assert from 'node:assert/strict';
import { localStamp, localRange, toEpoch, fromEpoch, windowFor, timelineModel, renderTimetable, renderTimeline, hardwareOptions, timetableNotice, escapeHtml } from '../public/views/render-timetable.js';
import { renderHost, renderClient } from '../public/views/render-devices.js';

// 화면은 보는 사람의 시간대를 쓴다. 이 파일의 기대 값은 서울 시간대 기준이다(다른 시간대는 test/timetable-zone.test.js).
process.env.TZ = 'Asia/Seoul';

const MIN = 60000, H = 3600000;
const NOW = Date.parse('2026-10-16T14:30:00+09:00');           // 14:30 KST
const view = (entries = [], extra = {}) => ({ now: NOW, hardware: [{ resourceId: 'r1', nodeId: 'wsl-node-1234', localId: 'GPU-1', kind: 'gpu', name: 'RTX 3080 Laptop', details: { memoryBytes: 16 * 1073741824 }, status: 'online', online: true, entries, ...extra }] });
const manual = (id, startAt, endAt, extra = {}) => ({ type: 'manual', id, startAt, endAt, purpose: 'Training run', by: 'Mac', phase: 'scheduled', warnings: [], ...extra });
const agent = (id, startAt, endAt, extra = {}) => ({ type: 'agent', id, startAt, endAt, purpose: 'agent work', by: 'wsl', phase: 'queued', ...extra });

test('times are shown and form values are read in the local zone (here Asia/Seoul)', () => {
  assert.equal(localStamp(NOW), '10/16 14:30');assert.equal(localStamp(NOW, { date: false }), '14:30');
  assert.equal(localRange(NOW, NOW + 90 * MIN), '10/16 14:30 – 16:00 GMT+9');assert.equal(localRange(NOW, NOW + 20 * H), '10/16 14:30 – 10/17 10:30 GMT+9');
  assert.equal(toEpoch('2026-10-16T14:30'), NOW);assert.equal(fromEpoch(NOW), '2026-10-16T14:30');assert.throws(() => toEpoch(''), /시각/);
  const today = windowFor('today', NOW);assert.equal(today.from, Date.parse('2026-10-16T00:00:00+09:00'));assert.equal(today.to - today.from, 24 * H);
  assert.equal(windowFor('week', NOW).to - today.from, 7 * 24 * H);assert.equal(windowFor('anything', NOW).range, 'today');
});

test('the timeline places manual and agent entries by time, clips to the window and marks now', () => {
  const m = timelineModel(view([manual('b1', NOW + 60 * MIN, NOW + 120 * MIN), agent('a1', NOW - 30 * MIN, NOW + 30 * MIN, { phase: 'running' }), manual('far', NOW + 3 * 24 * H, NOW + 3 * 24 * H + H)]), 'today', NOW);
  const seg = Object.fromEntries(m.rows[0].segments.map(s => [s.id, s]));
  assert.equal(Object.keys(seg).length, 2, 'an entry outside the window is not drawn');
  assert.ok(Math.abs(seg.b1.left - (15.5 / 24 * 100)) < 0.01);assert.ok(Math.abs(seg.b1.width - (1 / 24 * 100)) < 0.01);
  assert.ok(Math.abs(m.nowPercent - 14.5 / 24 * 100) < 0.01);
  const week = timelineModel(view([manual('far', NOW + 3 * 24 * H, NOW + 3 * 24 * H + H)]), 'week', NOW);assert.equal(week.rows[0].segments.length, 1);
  const clipped = timelineModel(view([agent('before', windowFor('today', NOW).from - 2 * H, windowFor('today', NOW).from + H)]), 'today', NOW).rows[0].segments[0];assert.equal(clipped.left, 0);assert.ok(Math.abs(clipped.width - 100 / 24) < 0.01);
  assert.ok(timelineModel(view([]), 'today', NOW + 2 * 24 * H).nowPercent > 0, 'the window follows the current day, so the now marker is always inside it');
});

test('no output carries an inline style attribute (the page CSP forbids them); positions travel as data attributes', async () => {
  const pv = await import('../public/views/render-project.js');
  const html = renderTimetable(view([manual('b1', NOW + H, NOW + 6 * H), agent('a1', NOW - 10 * MIN, NOW + 3 * H, { phase: 'running' })]), { now: NOW })
    + renderHost({ prepared: true, open: true, until: NOW + MIN, joinUrl: 'https://100.1.1.1:4321', hostNodeId: 'h', hostName: 'Mac', fingerprint: 'f'.repeat(64), resourceUrl: 'https://100.1.1.1:4320', requests: [request()], devices: [] }, undefined, NOW)
    + renderClient({ phase: 'waiting', code: '123456', url: 'https://x', fingerprint: 'f'.repeat(64), expiresAt: NOW, detected: [] }) + pv.renderSessionBoxes([{ alive: true, working: true, text: 'a', detail: 'b' }]);
  assert.equal(/\sstyle\s*=/.test(html), false);
  assert.match(renderTimetable(view([manual('b1', NOW + H, NOW + 6 * H)]), { now: NOW }), /data-left="64\.58" data-width="20\.83"/);
  // applyPositions writes the values through the CSSOM
  const { applyPositions } = await import('../public/views/render-timetable.js');
  const made = { style: {}, dataset: { left: '12.5', width: '3' } }, root = { querySelectorAll: () => [made] };
  applyPositions(root);assert.deepEqual(made.style, { left: '12.5%', width: '3%' });
});

test('manual and agent entries differ by class and by words, never by colour alone', () => {
  const html = renderTimetable(view([manual('b1', NOW + H, NOW + 6 * H), agent('a1', NOW - 10 * MIN, NOW + 3 * H, { phase: 'running' })]), { now: NOW });
  assert.match(html, /tt-segment manual scheduled/);assert.match(html, /tt-segment agent running/);
  assert.match(html, />수동 · 예정</);assert.match(html, />에이전트 · 사용 중</);assert.match(html, /<td>수동 예약<\/td>/);assert.match(html, /<td>에이전트 예약<\/td>/);
  assert.match(html, /RTX 3080 Laptop/);assert.match(html, /16 GB/);assert.match(html, /온라인/);assert.match(html, /GMT\+9/);
  assert.match(html, /aria-label="수동 예약 10\/16 15:30 – 20:30 GMT\+9 · 예정 · Training run"/);
});

test('only the host gets cancel and early-release buttons, and only where they are allowed', () => {
  const entries = [manual('soon', NOW + H, NOW + 2 * H), manual('now', NOW - H, NOW + H, { phase: 'active' }), manual('wait', NOW - H, NOW + H, { phase: 'waiting', warnings: [{ code: 'agent-reservation-running' }] }), manual('over', NOW - 3 * H, NOW - 2 * H, { phase: 'ended' }), agent('a', NOW, NOW + H)];
  const host = renderTimetable(view(entries), { now: NOW, readOnly: false });
  assert.equal((host.match(/data-block-action="cancel"/g) || []).length, 1);assert.equal((host.match(/data-block-action="release"/g) || []).length, 2);
  assert.match(host, /경고 · 사용 중인 예약과 겹침: 이미 허가·사용 중인 에이전트 예약이 있어 실제 시작은 그 종료 확인 뒤로 밀립니다. 끊지 않습니다./);assert.match(host, /앞선 사용이 끝나기를 기다림/);
  const participant = renderTimetable(view(entries), { now: NOW, readOnly: true });
  assert.equal(/data-block-action|<button/.test(participant), false, 'a participant device sees the table without any control');
  assert.match(participant, /수동 예약/);
});

test('unscheduled use is a visible, non-blocking warning; empty and escaped cases render safely', () => {
  const warn = renderTimetable(view([], { unscheduledUse: { since: NOW - 10 * MIN, lastSeenAt: NOW, usedMemoryBytes: 3 * 1073741824, utilizationPercent: 40 } }), { now: NOW });
  assert.match(warn, /시간표에 없는 사용 감지/);assert.match(warn, /3\.0 GiB/);assert.match(warn, /40%/);assert.match(warn, /막지는 않습니다/);
  assert.equal(/시간표에 없는 사용 감지/.test(renderTimetable(view([]), { now: NOW })), false);
  assert.match(renderTimetable({ now: NOW, hardware: [] }, { now: NOW }), /공유 하드웨어가 없습니다/);
  const evil = renderTimetable(view([manual('x', NOW + H, NOW + 2 * H, { purpose: '<img src=x onerror=1>', by: '<b>me</b>' })], { name: '<script>x</script>' }), { now: NOW });
  assert.doesNotMatch(evil, /<img|<script|<b>me/);assert.match(evil, /&lt;img/);
  assert.equal(escapeHtml('a&"\'<'), 'a&amp;&quot;&#39;&lt;');
  assert.match(hardwareOptions(view()), /<option value="r1">RTX 3080 Laptop · wsl-node<\/option>/);
});

test('the screen says the timetable is a promise, that a permission only orders use, and that enforcement waits for a dedicated executor', () => {
  const NOTICE = timetableNotice();
  assert.match(NOTICE, /시간표는 약속입니다/);assert.match(NOTICE, /프로그램이 강제하지 않습니다/);assert.match(NOTICE, /허가는 사용 순서 조정일 뿐 실행 권한이 아닙니다/);
  assert.match(NOTICE, /연구 학습 시작 등은 별도 승인 정책을 따릅니다/);assert.match(NOTICE, /강제 실행·종료 확인은 전용 실행기 도입 후에 열립니다/);
});

test('promise-based reservations show their own lifecycle, flags, notes and a release button only where the user may release', () => {
  const honor = (id, phase, extra = {}) => agent(id, NOW, NOW + 30 * MIN, { mode: 'honor', verification: 'honor', phase, warnings: [], flags: [], ...extra });
  const entries = [
    honor('q', 'queued'),
    honor('g', 'granted'),
    honor('u', 'in_use', { note: 'saving checkpoints' }),
    honor('f', 'finishing'),
    honor('c', 'unconfirmed', { note: '확인 회신이 시간 안에 오지 않았습니다.' }),
    honor('o', 'in_use', { warnings: [{ code: 'overrun' }], flags: ['overrun'] }),
    honor('l', 'granted', { warnings: [{ code: 'late_start' }], flags: ['late_start'] }),
    honor('p', 'in_use', { warnings: [{ code: 'peer_offline' }], flags: ['peer_offline'] }),
    honor('h', 'granted', { handoff: { by: 'user', fromReservationId: 'abc' } }),
    agent('plain', NOW, NOW + MIN, { phase: 'running' })
  ];
  const host = renderTimetable(view(entries), { now: NOW, readOnly: false }), part = renderTimetable(view(entries), { now: NOW, readOnly: true });
  for (const text of ['허가 대기', '허가됨 · 시작 통보 대기', '반납 확인 중', '반납 확인 대기 (사용자)', '시작 통보 늦음', '구간 초과', '기기 응답 없음', '사용 중 사유: saving checkpoints', '앞 예약이 사용자 확인으로 반납됨(에이전트 확인 없음)'])
    assert.match(host, new RegExp(text.replace(/[()]/g, '\\$&')), text);
  assert.match(host, /<td>에이전트 예약 · 약속 기반<\/td>/);assert.match(host, /<td>에이전트 예약<\/td>/, 'an executor-backed reservation keeps its plain label');
  assert.match(host, /tt-segment agent honor in_use overrun/);assert.match(host, /강제로 끊지 않으며 다음 예약은 반납까지 기다립니다/);assert.match(host, /자동 반납은 없습니다/);
  assert.deepEqual([...host.matchAll(/data-reservation-action="release" data-id="([^"]+)"/g)].map(m => m[1]).sort(), ['c', 'o'], 'only unconfirmed and overrun reservations can be released by the user');
  assert.equal(/data-reservation-action|<button/.test(part), false, 'a participant device sees no control');
  assert.match(part, /반납 확인 대기 \(사용자\)/);
});

const host = (extra = {}) => ({ prepared: true, open: false, until: null, joinUrl: null, hostNodeId: 'host-node-0001', hostName: 'Mac', fingerprint: 'f'.repeat(64), resourceUrl: 'https://100.1.1.1:4320', requests: [], devices: [], ...extra });
const request = (extra = {}) => ({ id: 'req1', status: 'pending', nodeId: 'wsl-node-1234', name: 'WSL PC', publicKeyHash: 'a'.repeat(64), hardware: [{ localId: 'GPU-1', kind: 'gpu', name: 'RTX 3080 Laptop', details: { memoryBytes: 16 * 1073741824 } }], createdAt: NOW, expiresAt: NOW + 10 * MIN, code: '123456', ...extra });

test('host panel: a joined device lists its agent credentials (first 8 characters) with a per-agent revoke button and never a token', () => {
  const device = { nodeId: 'wsl-node-1234', name: 'WSL PC', joinedAt: NOW, shared: ['GPU-1'], agents: [{ agent: 'abcd1234', issuedAt: NOW }, { agent: '<b>x</b>', issuedAt: NOW }] };
  const html = renderHost(host({ devices: [device] }), undefined, NOW);
  assert.match(html, /에이전트 자격/);assert.match(html, /2개/);assert.match(html, /abcd1234/);
  assert.match(html, /data-join-action="revoke-agent" data-node="wsl-node-1234" data-agent="abcd1234"/);assert.doesNotMatch(html, /<b>x<\/b>/);assert.doesNotMatch(html, /\sstyle\s*=/);
  assert.match(renderHost(host({ devices: [{ ...device, agents: [] }] }), undefined, NOW), /<td>없음<\/td>/);
});

test('host panel: server setup first, then a 10-minute join window with address and fingerprint, requests with codes', () => {
  assert.match(renderHost(host({ prepared: false }), undefined, NOW), /예약 서버 켜기/);
  const idle = renderHost(host(), undefined, NOW);assert.match(idle, /data-join-action="open"/);assert.match(idle, /꺼져 있으면 어떤 요청도 받지 않습니다/);assert.doesNotMatch(idle, /data-join-action="close"/);
  const open = renderHost(host({ open: true, until: NOW + 7 * MIN + 1000, joinUrl: 'https://100.1.1.1:4321', requests: [request()] }), undefined, NOW);
  assert.match(open, /참가 받는 중/);assert.match(open, /약 8분 뒤 자동으로 닫힙니다/);assert.match(open, /https:\/\/100\.1\.1\.1:4321/);assert.match(open, new RegExp('f'.repeat(64)));assert.match(open, /data-join-action="close"/);
  assert.match(open, /<h3>WSL PC<\/h3>/);
  assert.match(open, /aria-label="확인 코드 123456"/);assert.match(open, />123456</);assert.match(open, /RTX 3080 Laptop \(GPU · 16 GB\)/);
  assert.match(open, /data-join-action="approve" data-id="req1"/);assert.match(open, /data-join-action="reject" data-id="req1"/);assert.match(open, /같을 때만 승인/);
  assert.equal(/token|privateKey|ciphertext|envelope/i.test(open), false);
});

test('host panel: joined devices with hardware status and removal, and own hardware sharing checkboxes default to off', () => {
  const html = renderHost(
    host({ devices: [{ nodeId: 'wsl-node-1234', name: 'WSL PC', joinedAt: NOW, shared: ['GPU-1'] }] }),
    {
      hardware: [{ nodeId: 'wsl-node-1234', name: 'RTX 3080 Laptop', status: 'pending-online' }],
      candidates: [
        { id: 'c1', nodeId: 'host-node-0001', localId: 'GPU-9', kind: 'gpu', name: 'Mac GPU', details: {}, shared: false },
        { id: 'c2', nodeId: 'host-node-0001', localId: 'cpu', kind: 'cpu', name: 'CPU', details: {}, shared: true },
        { id: 'c3', nodeId: 'other', localId: 'x', kind: 'gpu', name: 'Not mine', details: {}, shared: false }
      ]
    },
    NOW
  );
  assert.match(html, /WSL PC/);assert.match(html, /등록 대기/);assert.match(html, /data-join-action="remove" data-node="wsl-node-1234"/);
  assert.match(html, /<input type="checkbox" data-share="c1" > Mac GPU/);assert.match(html, /<input type="checkbox" data-share="c2" checked> CPU/);assert.doesNotMatch(html, /Not mine/);
  assert.match(html, /기본은 모두 해제/);
  assert.equal(renderHost(null), '');
  assert.doesNotMatch(renderHost(host({ requests: [request({ name: '<img onerror=1>' })] }), undefined, NOW), /<img/);
});

test('participant panel: hardware unselected by default, waiting with the same code, joined summary, retry after rejection', () => {
  const detected = [{ localId: 'cpu', kind: 'cpu', name: 'CPU', details: { cores: 8 } }, { localId: 'GPU-1', kind: 'gpu', name: 'RTX 3080 Laptop', details: { memoryBytes: 16 * 1073741824 } }];
  const form = renderClient({ phase: 'idle', detected });
  assert.match(form, /주관 기기에 참가/);assert.match(form, /data-share-local="GPU-1"/);
  assert.doesNotMatch(form, /data-share-local="GPU-1" checked/);
  assert.doesNotMatch(form, /data-share-local="cpu" checked/, 'all hardware is unselected by default');
  assert.match(form, /data-join-action="probe"/);assert.match(form, /id="join-fingerprint"/);
  const waiting = renderClient({ phase: 'waiting', code: '123456', url: 'https://100.1.1.1:4321', fingerprint: 'f'.repeat(64), expiresAt: NOW + 10 * MIN, detected });
  assert.match(waiting, /주관 기기의 승인을 기다리는 중/);assert.match(waiting, /aria-label="확인 코드 123456"/);assert.match(waiting, /같은지/);assert.match(waiting, /data-join-action="reset"/);
  const joined = renderClient({ phase: 'joined', hostName: 'Mac', hostNodeId: 'host-node-0001', shared: ['GPU-1'], url: 'https://100.1.1.1:4321', observation: 'none', detected });
  assert.match(joined, /참가 완료/);assert.match(joined, /주관 기기 Mac/);assert.match(joined, /공유 중: RTX 3080 Laptop/);assert.match(joined, /보기 전용/);assert.doesNotMatch(joined, /<form/);
  const rejected = renderClient({ phase: 'rejected', reason: '주관 기기가 거절했습니다.', detected });
  assert.match(rejected, /거절됨 · 주관 기기가 거절했습니다\. 다시 참가할 수 있습니다/);assert.match(rejected, /id="join-client-form"/);
  assert.equal(renderClient(null), '');
});

test('devices screen: the host table shows each device\'s observation, the participant card shows the observation state with a reconnect button and revoked agent credentials', () => {
  const device = { nodeId: 'wsl-node-1234', name: 'WSL PC', joinedAt: NOW, shared: ['GPU-1'], agents: [] };
  const table = registry => renderHost(host({ devices: [device] }), undefined, NOW, registry);
  assert.match(table([]), /<th>관측<\/th>/);assert.match(table([]), /연결 없음/);
  assert.match(table([{ nodeId: device.nodeId, observation: { peerId: device.nodeId, receivedAt: NOW, lastError: null, stale: false } }]), /연결됨[\s\S]*마지막 수신/);
  assert.match(table([{ nodeId: device.nodeId, observation: { peerId: device.nodeId, receivedAt: null, lastError: null, stale: false } }]), /첫 수신 대기/);
  const broken = table([{ nodeId: device.nodeId, observation: { peerId: device.nodeId, receivedAt: NOW, lastError: '<img src=x onerror=1>', stale: true } }]);
  assert.match(broken, /끊김/);assert.doesNotMatch(broken, /<img/);assert.doesNotMatch(broken, /\sstyle\s*=/);
  const base = { phase: 'joined', hostName: 'Mac', hostNodeId: 'host-node-0001', shared: [], url: 'https://100.1.1.1:4321', detected: [] };
  const ok = renderClient({ ...base, observation: 'connected', observationPeer: { receivedAt: NOW, lastError: null, stale: false } });
  assert.match(ok, /프로젝트 상태 공유 연결됨/);assert.match(ok, /data-join-action="reconnect"[^>]*>다시 연결/, 'the remembered host card always offers reconnect');
  const failed = renderClient({ ...base, observation: 'failed', observationReason: '연결 정보를 확인하세요' });
  assert.match(failed, /끊김/);assert.match(failed, /연결 정보를 확인하세요/);assert.match(failed, /data-join-action="reconnect"[^>]*>다시 연결/);
  assert.match(renderClient({ ...base, observation: 'connected', observationPeer: { receivedAt: NOW, lastError: 'timeout', stale: false } }), /data-join-action="reconnect"/, 'a connection that later breaks offers the same button');
  assert.match(renderClient({ ...base, observation: 'none' }), /프로젝트 상태 공유 없음/);
  const revoked = renderClient({ ...base, observation: 'connected', revokedAgents: [{ agent: 'abcd1234', at: NOW }, { agent: '<b>x</b>', at: NOW }] });
  assert.match(revoked, /예약 자격을 폐기했습니다[\s\S]*abcd1234[\s\S]*다시 합류/);assert.doesNotMatch(revoked, /<b>x<\/b>/);
  assert.doesNotMatch(renderClient({ ...base, observation: 'connected' }), /폐기했습니다/);
});


test('host panel: the share notice shows next to the observation state in all three cases (cut off, connected, waiting for the first receive)', () => {
  const device = { nodeId: 'wsl-node-1234', name: 'WSL PC', joinedAt: NOW, shared: [], agents: [] };
  const note = '폴더 선택 1개는 그 폴더의 목표가 프로젝트로 묶여 사라졌습니다. 프로젝트를 다시 고르세요.';
  const registry = observation => [{ nodeId: device.nodeId, observation }];
  const cell = observation => renderHost(host({ devices: [device] }), undefined, NOW, registry({ shareLimit: note, ...observation }));
  assert.match(cell({ receivedAt: NOW }), /연결됨.*프로젝트를 다시 고르세요/);
  assert.match(cell({ receivedAt: NOW, stale: true }), /끊김.*프로젝트를 다시 고르세요/);
  assert.match(cell({}), /첫 수신 대기.*프로젝트를 다시 고르세요/);
  assert.doesNotMatch(renderHost(host({ devices: [device] }), undefined, NOW, registry({ receivedAt: NOW })), /다시 고르세요/);
});
