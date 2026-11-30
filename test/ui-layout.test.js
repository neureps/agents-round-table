import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  normalizeLayout,
  normalizeTheme,
  renderRoundtableSeats,
  renderIdeExplorer,
  renderIdeStatusbar
} from '../public/views/render-ide-shell.js';

test('1. normalizeLayout and normalizeTheme fallbacks', () => {
  assert.equal(normalizeLayout('ide'), 'ide');
  assert.equal(normalizeLayout('studio'), 'studio');
  assert.equal(normalizeLayout('unknown'), 'studio');
  assert.equal(normalizeLayout(null), 'studio');

  assert.equal(normalizeTheme('dark'), 'dark');
  assert.equal(normalizeTheme('light'), 'light');
  assert.equal(normalizeTheme('custom'), 'light');
  assert.equal(normalizeTheme(undefined), 'light');
});

test('2. roundtable cards show roles and actual active trio bindings without repeated project names', () => {
  const state = {
    projects: [{ id: 'p1', name: '프로젝트 <이름>', roles: { leadSessionId: 'old', workerSessionId: 'old', reviewerSessionId: 'old' } }],
    runs: [{ id: 'r1', projectId: 'p1', status: 'working', sessionId: 'lead', workerId: 'worker', reviewerId: 'reviewer', requiresReservation: true }],
    sessions: [
      { id: 'lead', name: '새 프로젝트 · 총괄', provider: 'codex', model: 'Sol', state: 'idle' },
      { id: 'worker', name: 'Codex · labproj 3', provider: 'codex', model: 'Luna', state: 'working' },
      { id: 'reviewer', name: '등록된 리뷰 이름', provider: 'codex', model: 'Astra', state: 'disconnected' },
      { id: 'old', name: '이전 세션', provider: 'other', model: 'old-model', state: 'idle' }
    ],
    deliveries: [{ sessionId: 'worker', status: 'running' }]
  };
  const html = renderRoundtableSeats(state, 'p1');
  const card = role => html.match(new RegExp(`<div class="roundtable-seat-card seat-${role}[^]*?(?=<div class="roundtable-seat-card|</div></div>$)`))?.[0];
  assert.doesNotMatch(html, /프로젝트 &lt;이름&gt;|seat-agent-name/);
  for (const role of ['총괄','실행','리뷰']) assert.match(html, new RegExp(`</span> ${role}</span>`));
  assert.match(card('coordinator'), /codex · Sol/);
  assert.match(card('worker'), /codex · Luna/);
  assert.match(card('worker'), /tone-working/);
  assert.match(card('reviewer'), /codex · Astra/);
  assert.match(card('reviewer'), /연결 끊김/);
  for (const name of ['새 프로젝트 · 총괄', 'Codex · labproj 3', '등록된 리뷰 이름', 'old-model']) assert.ok(!html.includes(name));
  state.projects[0].name = '변경한 제목';
  assert.doesNotMatch(renderRoundtableSeats(state, 'p1'), /변경한 제목/);
  assert.equal(state.sessions[0].name, '새 프로젝트 · 총괄');
});

test('roundtable cards follow pair and solo bindings, missing sessions, and inactive project roles', () => {
  const project = { id: 'p1', name: '프로젝트', roles: { leadSessionId: 'old', workerSessionId: 'old', reviewerSessionId: 'old' } };
  const sessions = [
    { id: 'lead', provider: 'codex', model: 'Sol' },
    { id: 'worker', provider: 'codex', model: 'Luna' },
    { id: 'old', provider: 'codex', model: 'Old' }
  ];
  const render = run => renderRoundtableSeats({ projects: [project], sessions, runs: run ? [{ projectId: 'p1', status: 'working', ...run }] : [] }, 'p1');
  const card = (html, role) => html.match(new RegExp(`<div class="roundtable-seat-card seat-${role}[^]*?(?=<div class="roundtable-seat-card|</div></div>$)`))?.[0];
  const pair = render({ sessionId: 'worker', coordinatorId: 'lead', reviewerId: 'lead' });
  assert.match(card(pair, 'coordinator'), /codex · Sol/);
  assert.match(card(pair, 'worker'), /codex · Luna/);
  assert.match(card(pair, 'reviewer'), /codex · Sol/);
  const solo = render({ sessionId: 'worker', workerId: null, reviewerId: null });
  assert.match(card(solo, 'coordinator'), /codex · Luna/);
  assert.match(card(solo, 'worker'), /codex · Luna/);
  assert.match(card(solo, 'reviewer'), /미배정/);
  assert.doesNotMatch(solo, /codex · Old/);
  const missing = render({ sessionId: 'missing', workerId: 'missing-worker', reviewerId: 'missing-reviewer', requiresReservation: true });
  assert.equal((missing.match(/title="미배정"/g) || []).length, 3);
  assert.doesNotMatch(missing, /codex · Old/);
  const notReserved = render({ sessionId: 'lead', workerId: 'worker', requiresReservation: false });
  assert.match(card(notReserved, 'worker'), /codex · Sol/);
  const inactive = render(null);
  assert.equal((inactive.match(/codex · Old/g) || []).length, 3);
});

test('3. renderIdeExplorer renders project tree, unit badges, and unassigned section', () => {
  const state = {
    projects: [
      { id: 'p1', name: '프로젝트 Alpha' },
      { id: 'p2', name: '프로젝트 Beta' }
    ],
    runs: [
      { id: 'r1', projectId: 'p1', title: '단위 작업 1', status: 'working' },
      { id: 'r2', projectId: 'p1', title: '단위 작업 2', status: 'completed' },
      { id: 'r3', projectId: 'p1', title: '단위 작업 3', status: 'blocked' },
      { id: 'r_un', projectId: null, title: '미분류 목표', status: 'idle' }
    ],
    sessions: [
      { id: 's1', state: 'idle' },
      { id: 's2', state: 'working' }
    ]
  };

  const decisions = [
    { here: true, projectId: 'p1' },
    { here: true, projectId: 'p1' }
  ];

  const html = renderIdeExplorer(state, {
    selectedProject: 'p1',
    selectedRun: 'r1',
    decisions
  });

  assert.match(html, /ide-explorer-inner/);
  assert.match(html, /프로젝트 Alpha/);
  assert.match(html, /ide-decision-badge.*2/); // 2건의 결정 대기
  assert.match(html, /단위 작업 1/);
  assert.match(html, /ide-tree-unit active/); // r1 선택됨
  assert.match(html, /미분류 목표 \(1\)/); // 미분류 1개
  assert.match(html, /에이전트 연결.*2대 가용/);
});

test('4. renderIdeStatusbar renders status items and warnings', () => {
  const state = {
    projects: [{ id: 'p1', name: '프로젝트 Gamma' }],
    runs: [
      { id: 'r1', projectId: 'p1', status: 'waiting_result' },
      { id: 'r2', projectId: 'p1', status: 'evaluating' }
    ],
    deliveries: [{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }],
    resources: {
      scheduler: {
        reservations: [{ id: 'res1', phase: 'granted' }]
      }
    }
  };

  const decisions = [{ here: true, projectId: 'p1' }];

  const html = renderIdeStatusbar(state, {
    selectedProject: 'p1',
    decisions,
    connectionText: 'LAN 연결됨'
  });

  assert.match(html, /ide-statusbar-inner/);
  assert.match(html, /LAN 연결됨/);
  assert.match(html, /프로젝트 Gamma/);
  assert.match(html, /목표 실행 2개/);
  assert.match(html, /결정 대기 1건/);
  assert.match(html, /공유 하드웨어 예약 1건/);
  assert.doesNotMatch(html, /누적 전송|유휴 재촉/, 'no internal counters in the status bar');
  assert.match(renderIdeStatusbar({}, { receivedAt: Date.UTC(2026, 10, 29, 6, 32) }), /마지막 갱신 \d{2}:32/);
});

test('5. Static Invariant: No inline style="..." attribute in public/ html/js files (CSP compliance)', async () => {
  const publicDir = path.join(import.meta.dirname, '../public');

  async function getFiles(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...await getFiles(fullPath));
      } else if (entry.name.endsWith('.html') || entry.name.endsWith('.js')) {
        files.push(fullPath);
      }
    }
    return files;
  }

  const files = await getFiles(publicDir);
  for (const f of files) {
    const content = await readFile(f, 'utf8');
    const rel = path.relative(publicDir, f);
    assert.equal(
      content.includes('style="'),
      false,
      `File ${rel} must not contain inline style="..." (CSP style-src 'self')`
    );
  }
});

test('6. Static Invariant: Asset naming convention matches server.js ASSET_RE', async () => {
  const assetRe = /^((?:[a-z0-9-]+\/)*[a-z0-9-]+)(\.js|\.css|\.webmanifest|\.png)$/;
  const publicDir = path.join(import.meta.dirname, '../public');

  async function getFiles(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...await getFiles(fullPath));
      } else {
        files.push(path.relative(publicDir, fullPath));
      }
    }
    return files;
  }

  const files = await getFiles(publicDir);
  for (const rel of files) {
    if (rel === 'index.html') continue; // index.html is root route
    assert.ok(
      assetRe.test(rel),
      `Asset ${rel} must match server.js ASSET_RE (lowercase alphanumeric and hyphens only)`
    );
  }
});

test('7. WCAG Contrast Check: Light and Dark core pairs must have contrast ratio >= 4.5:1', async () => {
  function parseHex(hex) {
    const clean = hex.replace('#', '');
    const num = parseInt(clean, 16);
    return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
  }

  function channelLuminance(c) {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  }

  function luminance(rgb) {
    const [r, g, b] = rgb.map(channelLuminance);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  function contrastRatio(hex1, hex2) {
    const l1 = luminance(parseHex(hex1));
    const l2 = luminance(parseHex(hex2));
    const brighter = Math.max(l1, l2);
    const darker = Math.min(l1, l2);
    return (brighter + 0.05) / (darker + 0.05);
  }

  const css = await readFile(new URL('../public/ui-layouts.css', import.meta.url), 'utf8');
  const tokens = selector => Object.fromEntries([...css.match(selector)[1].matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})/gi)].map(m => [m[1], m[2]]));
  const light = tokens(/:root\s*\{([^}]+)\}/);
  const dark = tokens(/body\[data-theme="dark"\]\s*\{([^}]+)\}/);
  const checkPairs = [];
  for (const [name, theme] of [['Light',light],['Dark',dark]]) {
    for (const [fg,bg] of [['ink','panel'],['ink','bg'],['muted','panel'],['muted','bg'],
      ['on-primary','primary'],['on-primary','primary-hover'],['on-secondary','secondary'],
      ['warn-ink','warn-bg'],['danger-ink','danger-bg']]) {
      assert.ok(theme[fg] && theme[bg], `${name} ${fg}/${bg} tokens exist`);
      checkPairs.push([`${name} --${fg} on --${bg}`,theme[fg],theme[bg]]);
    }
  }
  const styles = await readFile(new URL('../public/style.css', import.meta.url), 'utf8');
  const chipColors = kind => {
    const declaration = styles.match(new RegExp(`\\.agent-chip\\.${kind}\\{([^}]+)\\}`))[1];
    return [declaration.match(/(?:^|;)color:(#[0-9a-f]{6})/i)[1], declaration.match(/background:(#[0-9a-f]{6})/i)[1]];
  };
  assert.match(styles, /\.agent-chip\.run \.agent-mark,\.agent-chip\.stop \.agent-mark\{color:inherit\}/);
  assert.match(css, /\.ide-status-item\.warn-indicator\s*\{\s*color:\s*var\(--status-warning\)/);
  const statusbar = css.match(/body\[data-layout="ide"\] \.ide-statusbar\s*\{[^}]*background:\s*(#[0-9a-f]{6})/i)[1];
  const darkStatusbar = css.match(/body\[data-theme="dark"\]\[data-layout="ide"\] \.ide-statusbar\s*\{[^}]*background:\s*(#[0-9a-f]{6})/i)[1];
  checkPairs.push(['Sidebar text on background','#f8edd9','#352519'],
    ['Sidebar selected on background','#dfae68','#573c2a'],
    ['Light IDE text',light.ink,statusbar],['Light IDE hint',light.muted,statusbar],
    ['Light IDE decision warning',light['status-warning'],statusbar],
    ['Dark IDE decision warning',dark['status-warning'] || light['status-warning'],darkStatusbar],
    ['Running agent label',...chipColors('run')],['Stopped agent label',...chipColors('stop')]);

  for (const [name, fg, bg] of checkPairs) {
    const ratio = contrastRatio(fg, bg);
    assert.ok(
      ratio >= 4.5,
      `${name} (${fg} on ${bg}) ratio is ${ratio.toFixed(2)}:1, must be >= 4.5:1 (WCAG AA)`
    );
  }
});

test('theme switching keeps the initial mobile color and install manifest aligned', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const manifest = JSON.parse(await readFile(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));
  const meta = { content: html.match(/name="theme-color" content="(#[0-9a-f]+)"/i)[1] };
  const previous = globalThis.document;
  globalThis.document = { body: { dataset: {} }, querySelector: selector => selector === 'meta[name="theme-color"]' ? meta : null };
  try {
    const { applyTheme } = await import('../public/views/ui-layout.js');
    assert.equal(meta.content, '#f9f8f7');
    assert.equal(meta.content, manifest.theme_color);
    assert.equal(meta.content, manifest.background_color);
    applyTheme('dark', false);
    assert.equal(meta.content, '#211a15');
    applyTheme('light', false);
    assert.equal(meta.content, manifest.theme_color);
  } finally { globalThis.document = previous; }
});

test('seat reconnect is offered only for the bound disconnected managed session without uncertain delivery', () => {
  const project={id:'p',name:'프로젝트',roles:{leadSessionId:'old',workerSessionId:'old',reviewerSessionId:'old'}};
  const run={projectId:'p',status:'blocked',sessionId:'lead',workerId:'worker',reviewerId:'review',requiresReservation:true};
  const sessions=[{id:'lead',transport:'managed',state:'disconnected',provider:'codex'},
    {id:'worker',transport:'manual',state:'disconnected',provider:'codex'},
    {id:'review',transport:'managed',state:'disconnected',provider:'codex'},
    {id:'old',transport:'managed',state:'disconnected',provider:'codex'}];
  const render=(over={})=>renderRoundtableSeats({projects:[project],runs:[run],sessions,deliveries:[],...over},'p');
  const html=render({deliveries:[{sessionId:'review',status:'uncertain'}]});
  assert.match(html,/data-reconnect="lead" data-seat-reconnect aria-label="총괄 다시 연결"/);
  assert.doesNotMatch(html,/data-reconnect="(?:worker|review|old)"/);
  const clean=render();
  assert.match(clean,/data-reconnect="review" data-seat-reconnect aria-label="리뷰 다시 연결"/);
  assert.doesNotMatch(render({sessions:sessions.filter(s=>s.id!=='lead')}),/data-reconnect="lead"/);
  assert.doesNotMatch(render({sessions:sessions.map(s=>s.id==='lead'?{...s,state:'idle'}:s)}),/data-reconnect="lead"/);
  const pair=render({runs:[{...run,sessionId:'worker',coordinatorId:'lead',workerId:null,reviewerId:'lead'}]});
  assert.equal((pair.match(/data-reconnect="lead"/g)||[]).length,2);
  assert.match(pair,/aria-label="총괄 다시 연결"/);
  assert.match(pair,/aria-label="리뷰 다시 연결"/);
  const solo=render({runs:[{...run,sessionId:'lead',workerId:null,reviewerId:null}]});
  assert.equal((solo.match(/data-reconnect="lead"/g)||[]).length,2);
  assert.match(solo,/aria-label="실행 다시 연결"/);
  assert.doesNotMatch(render({deliveries:[{sessionId:'lead',status:'uncertain'}]}),/data-reconnect="lead"/);
});


test('seat connection styles preserve distinct status colors', async () => {
  const css=await readFile(new URL('../public/ui-layouts.css',import.meta.url),'utf8');
  assert.match(css,/\.tone-working \.seat-status-dot\s*\{\s*background:\s*var\(--green\)/);
  assert.match(css,/\.tone-down \.seat-status-dot\s*\{\s*background:\s*var\(--danger-line\)/);
  assert.equal((css.match(/^\.seat-reconnect\s*\{/gm)||[]).length,1);
});
