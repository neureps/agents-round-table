// 먼저 말 걸기(C6): 사용자만 정할 수 있는 결정이 쌓이거나 일이 막혀 멈추면 총괄 대화 창에 결정 묶음을 먼저 쓴다. 주기 전송은 하지 않는다.
// 묶음은 앱이 열린 결정 항목에서 결정적으로 만든다(모델 호출 없음): 상태 한 줄 → 항목마다 배경·선택지·추천 → 「추천대로 하면」.
// 00:00~07:00(KST)에도 써 두되 알림은 보류한다(push/service.js가 chatBundleHeld로 물어본다). 항목 번호는 대화 문맥에 실려, 「5번 빼고 제안대로」 같은 답이 항목에 연결된다(C5 actions).
import { clipWords } from '../../../public/shared/clip-words.js';
import { runTitle } from '../plain-report.js';
import { createHash } from 'node:crypto';
import { cleanLine } from '../../core/text.js';
import { maskSecrets } from '../../core/diagnostics.js';
import { isNight } from '../autopilot/common.js';
import { m, render, isMsg } from '../../../public/i18n/index.js';
import { clipKeep } from '../../core/clip-msg.js';

// 계기 이름 → 묶음 머리글. 요청(chatBundleRequest)으로 오는 계기: 리뷰가 묶어서 물어보라고 한 때(review).
// 방해금지 끝(quiet_end): 그 기간의 대신 결정 요약. 목표 끝(goal_end): 결과 한 줄과 남은 계획.
function requestHeadline(engine, project, request) {
  if (!request) return null;
  if (request.reason === 'review') return m('srvcards.bundle.review');
  if (request.reason === 'quiet_end') {
    const rows = engine.store.where('meta', 'projectId', project.id).filter(m => m.kind === 'quiet-decision' && m.quietGeneration === request.generation).sort((a, b) => a.at - b.at);
    return m('srvcards.bundle.quietEnd', rows.length, rows.length ? m('srvcards.slash', ...rows.slice(-3).map(r => pick(line(r.summary, 70), r.summaryMsg))) : '');
  }
  if (request.reason === 'goal_end') {
    const run = engine.store.get('runs', request.runId), remaining = (project.intake?.goalChoices || []).filter(c => c.status === 'proposed').length;
    return m('srvcards.bundle.goalEnd', line(runTitle(run), 80), run?.reason ? pick(line(run.reason, 120), run.reasonMsg) : '', remaining);
  }
  return null;
}
// 목표가 끝난 뒤 다음 목표가 바로 이어지는가(열린 결정도 없을 때 묶음을 쓰지 않는 근거)
const continues = project => project.autopilot?.mode === 'auto' && !project.autopilot.stopped && !project.paused && (project.intake?.goalChoices || []).some(c => c.status === 'proposed');
export const BUNDLE_MIN_ITEMS = 2, BUNDLE_MAX_ITEMS = 12, BUNDLE_GAP_MS = 5 * 60_000;
const line = (value, max) => maskSecrets(cleanLine(value, max));
// 묶음에 옮겨 적은 글이 원래 문장의 키를 한국어로 푼 것과 같으면 키를, 아니면(잘렸거나 사용자·모델의 글이면) 글을 넣는다.
const pick = (shown, msg) => clipKeep(shown, msg);
// 결함 128: 목표 번호가 붙은 제목(「3. …」) 앞에 묶음 번호가 또 붙어 「1) 3. …」처럼 보이지 않게 「목표 3 · …」으로 적는다.
function goalNamed(title) {
  const found = /^(\d+)\. (.+)$/s.exec(title);
  const msg = found ? m('srvcards.bundle.goalNumbered', found[1], found[2]) : null;
  return msg ? { title: String(msg), msg } : { title, msg: null };
}
// 키가 없는 긴 글은 낱말 경계에서 자르고 「…」을 붙인다. 키가 있으면 지금처럼 앞부분만 자른다(화면이 자른 문장을 자기 언어로 푼다).
const clipped = (value, msg, max) => (isMsg(msg) ? line(value, max) : clipWords(line(value, Number.MAX_SAFE_INTEGER), max));
const digestOf = ids => createHash('sha256').update([...ids].sort().join('\n')).digest('hex').slice(0, 12);

// 선택지는 내부 id가 아니라 글자(a, b, c …)로 보여 준다: 그 항목 선택지의 표시 순서다. 총괄은 문맥의 「a=id」 대응표로 정확한 option id를 낸다.
export const letterOf = index => String.fromCharCode(97 + index);
const recommendedIndex = row => row.recommendation ? row.options.findIndex(o => o.id === row.recommendation || o.label === row.recommendation) : -1;
const recommendationText = row => { const i = recommendedIndex(row);return i >= 0 ? `${letterOf(i)}) ${row.options[i].label}` : row.recommendation; };
export const letterTable = row => row.options.map((o, i) => `${letterOf(i)}=${o.id}`).join(', ');
// 묶음 본문: 틀(번호·선택지·추천)은 결정적이고, 총괄의 정리(배경·근거 파일·추천 이유)가 오면 항목마다 덧붙인다.
export function renderBundleText(parts, rows, enriched) {
  const by = new Map((enriched?.items ?? []).map(e => [e.n, e]));
  return [...(parts.headline ? [parts.headline] : []), ...(enriched?.summary ? [enriched.summary] : []), parts.stateLine,
    ...rows.map(r => { const e = by.get(r.n);
      return `${r.n}. ${r.title}${r.detail ? ` — ${r.detail}` : ''}${e?.background ? `\n   배경: ${e.background}` : ''}${e?.evidence?.length ? `\n   근거 파일: ${e.evidence.join(', ')}` : ''}\n   선택지: ${r.options.map((o, i) => `${letterOf(i)}) ${o.label}${o.text ? '(글 필요)' : ''}`).join(' · ')}${r.recommendation ? `\n   추천: ${recommendationText(r)}${e?.why ? ` — ${e.why}` : ''}` : e?.why ? `\n   추천 이유: ${e.why}` : ''}`; }),
    ...(parts.deferredLine ? [parts.deferredLine] : []), parts.footer].join('\n');
}
// 같은 본문의 「키 + 값」(화면 언어용). said: 묶음을 쓸 때 알던 문장의 키(headline·stateLine·deferredLine·footer·rows).
export function bundleMsg(parts, rows, enriched, said) {
  const by = new Map((enriched?.items ?? []).map(e => [e.n, e]));
  const body = (r, index) => {
    const e = by.get(r.n), keys = said.rows?.[index] ?? {}, labels = r.options.map((o, i) => pick(o.label, keys.options?.[i]));
    const at = recommendedIndex(r), recommended = at >= 0 ? m('srvcards.bundle.lettered', letterOf(at), labels[at]) : pick(r.recommendation, keys.recommendation);
    return m('srvcards.concat', `${r.n}. `, pick(r.title, keys.title), r.detail ? m('srvcards.concat', ' — ', pick(r.detail, keys.detail)) : '',
      e?.background ? m('srvcards.bundle.background', e.background) : '', e?.evidence?.length ? m('srvcards.bundle.evidence', e.evidence.join(', ')) : '',
      m('srvcards.bundle.options', m('srvcards.dot', ...r.options.map((o, i) => m('srvcards.bundle.option', letterOf(i), labels[i], o.text ? m('srvcards.bundle.needsText') : '')))),
      r.recommendation ? m('srvcards.concat', m('srvcards.bundle.recommend', recommended), e?.why ? ` — ${e.why}` : '') : e?.why ? m('srvcards.bundle.recommendWhy', e.why) : '');
  };
  return m('srvcards.lines', ...(parts.headline ? [pick(parts.headline, said.headline)] : []), ...(enriched?.summary ? [enriched.summary] : []), pick(parts.stateLine, said.stateLine),
    ...rows.map(body), ...(parts.deferredLine ? [pick(parts.deferredLine, said.deferredLine)] : []), pick(parts.footer, said.footer));
}
// 총괄 회신을 검증한다: 틀에 있는 번호의 background·evidence·why만 받고, 번호·선택지·id를 바꾸는 내용은 버린다. 쓸 만한 항목이 없으면 null.
export function readBundleEnrichment(value, rows) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.items)) return null;
  const known = new Set(rows.map(r => r.n)), items = [], seen = new Set();
  for (const e of value.items) {
    if (!e || typeof e !== 'object' || !known.has(e.n) || seen.has(e.n)) continue;
    const background = line(e.background, 600), why = line(e.why, 300);
    const evidence = (Array.isArray(e.evidence) ? e.evidence : []).filter(p => typeof p === 'string').map(p => line(p, 200)).filter(Boolean).slice(0, 5);
    if (!background && !why && !evidence.length) continue;
    seen.add(e.n);items.push({ n: e.n, background, evidence, why });
  }
  return items.length ? { items, summary: line(value.summary, 400) } : null;
}

export const chatProactive = {
  // 사용자가 정할 항목: 이 기기에서 답할 수 있고(here), 알림 대상이며, 선택지가 있는 것
  bundleItems(projectId, all = null) {
    return this.chatOpenItems(projectId, undefined, all).filter(i => i.notify !== false && !i.info && i.options.length).slice(0, BUNDLE_MAX_ITEMS);
  },
  // 계기: pile(결정 2건 이상) 또는 stopped(멈췄고 1건 이상). 지금 계기가 없으면 null
  bundleTrigger(project, items) {
    if (items.length >= BUNDLE_MIN_ITEMS) return 'pile';
    if (items.length && (project.paused || project.autopilot?.stopped)) return 'stopped';
    return null;
  },
  // 다른 경로가 「지금 묶음을 써 달라」고 남기는 요청. 다음 tick이 처리한다(같은 계기는 하나만 쌓인다).
  chatBundleRequest(projectId, reason, extra = {}) {
    const key = `chat-bundle-request:${projectId}:${reason}`;
    if (this.store.get('meta', key)?.done !== true && this.store.get('meta', key)) return;
    this.store.put('meta', { id: key, kind: 'chat-bundle-request', projectId, reason, at: this.now(), ...extra });
  },
  buildBundle(project, items, trigger, headline = null) {
    const deferred = project.quietPlanNarrowed?.deferred;
    const state = project.paused ? m('srvcards.bundle.paused') : project.autopilot?.stopped ? m('srvcards.bundle.stopped', pick(line(project.autopilot.stopped.reason, 80), project.autopilot.stopped.reasonMsg)) : m('srvcards.bundle.ready');
    const named = items.map(item => goalNamed(line(item.title || item.summary, 120)));
    const rows = items.map((item, index) => ({ n: index + 1, id: item.id, kind: item.kind, title: named[index].title, detail: clipped(item.detail || item.summary, item.detail ? item.detailMsg : item.summaryMsg, 240),
      recommendation: clipped(item.recommendation, item.recommendationMsg, 160) || null, options: item.options.map(o => ({ id: o.id, label: line(o.label, 40), text: o.text === 'required' })) }));
    const stateMsg = rows.length ? m('srvcards.bundle.stateWaiting', project.name || project.id, state, rows.length) : m('srvcards.bundle.stateNone', project.name || project.id, state);
    const deferredMsg = Array.isArray(deferred) && deferred.length ? m('srvcards.bundle.deferred', deferred.slice(0, 8).map(d => line(typeof d === 'string' ? d : d?.title, 60)).filter(Boolean).join(', ')) : null;
    const footerMsg = !rows.length ? m('srvcards.bundle.footerIdle') : rows.some(r => r.recommendation) ? m('srvcards.bundle.footerRecommended', m('srvcards.comma', ...rows.filter(r => r.recommendation).map(r => recommendedIndex(r) >= 0 ? m('srvcards.bundle.pickLetter', r.n, letterOf(recommendedIndex(r))) : m('srvcards.bundle.pickText', r.n, r.recommendation)))) : m('srvcards.bundle.footerLetters');
    const parts = { headline: headline ? String(headline) : headline, stateLine: String(stateMsg), deferredLine: deferredMsg ? String(deferredMsg) : null, footer: String(footerMsg) };
    const said = { headline: isMsg(headline) ? headline : null, stateLine: stateMsg, deferredLine: deferredMsg, footer: footerMsg,
      rows: items.map((item, index) => ({ title: named[index].msg ?? (item.title ? item.titleMsg : item.summaryMsg), detail: item.detail ? item.detailMsg : item.summaryMsg, recommendation: item.recommendationMsg, options: item.options.map(o => o.labelMsg ?? null) })) };
    const text = renderBundleText(parts, rows, null);
    return { rows, text, textMsg: bundleMsg(parts, rows, null, said), said, parts, trigger, deferred: Array.isArray(deferred) ? deferred.length : 0 };
  },
  // tick: 프로젝트마다 계기를 보고 같은 항목 묶음이 아직 없으면 한 번 쓴다
  chatProactiveTick(projects = this.store.peekAll('projects')) {
    let all = null;      // 결정함 목록은 한 번만 만든다(프로젝트마다 다시 만들던 것, 구조 개선 6번). 묶음을 쓰고 나면 다음 프로젝트부터 다시 만든다
    for (const project of projects) {
      all ??= this.chatDecisionList();
      const items = this.bundleItems(project.id, all), trigger = this.bundleTrigger(project, items);
      const prior = this.store.peekWhere('meta', 'kind', 'chat-bundle').filter(b => b.projectId === project.id).sort((a, b) => b.at - a.at);
      const digest = digestOf(items.map(i => i.id));
      this.detectGoalEnds(project);
      const requests = this.store.peekWhere('meta', 'kind', 'chat-bundle-request').filter(r => r.projectId === project.id && !r.done);
      if (requests.length) {      // 요청된 계기: 열린 결정이 있으면(목표 끝은 다음 목표가 이어지지 않을 때도) 같은 항목이어도 이 계기로 새로 쓴다. 쓸 일이 없으면 버리고, 직전 묶음과 너무 가까우면 다음 tick으로 미룬다
        const first = requests[0], wanted = items.length > 0 || (first.reason === 'goal_end' && !continues(project));
        if (wanted && prior[0] && this.now() - prior[0].at < BUNDLE_GAP_MS) continue;
        for (const r of requests) this.store.put('meta', { ...r, done: true, doneAt: this.now() });
        if (wanted) { this.writeBundle(project, items, first.reason, prior, digest, first);all = null;continue; }
      }
      if (!trigger) { for (const b of prior.filter(b => b.status === 'open')) this.store.put('meta', { ...b, status: 'closed', closedAt: this.now() });continue; }
      if (prior[0]?.digest === digest && prior[0].status === 'open') continue;
      if (prior[0] && this.now() - prior[0].at < BUNDLE_GAP_MS) continue;
      this.writeBundle(project, items, trigger, prior, digest);all = null;
    }
  },
  // 새로 끝난(completed) 목표를 찾아 goal_end 요청을 남긴다. 처음 보는 프로젝트의 지난 목표는 알리지 않고 기록만 한다.
  detectGoalEnds(project) {
    const key = `chat-bundle-seen:${project.id}`, state = this.store.get('meta', key), seen = new Set(state?.runs || []);
    const done = this.store.peekWhere('runs', 'projectId', project.id).filter(r => r.status === 'completed');
    const fresh = done.filter(r => !seen.has(r.id));
    if (state && !fresh.length) return;
    this.store.put('meta', { id: key, kind: 'chat-bundle-seen', projectId: project.id, runs: done.map(r => r.id).slice(-200), at: this.now() });
    if (state) this.chatBundleRequest(project.id, 'goal_end', { runId: fresh.at(-1).id });
  },
  writeBundle(project, items, trigger, prior, digest, request = null) {
    for (const b of prior.filter(b => b.status === 'open')) this.store.put('meta', { ...b, status: 'superseded', closedAt: this.now() });
    const bundle = this.buildBundle(project, items, trigger, requestHeadline(this, project, request)), now = this.now();
    const row = { id: `chat-bundle:${project.id}:${digest}:${now}`, kind: 'chat-bundle', projectId: project.id, digest, at: now, status: 'open', trigger, items: bundle.rows, parts: bundle.parts, text: bundle.text, textMsg: bundle.textMsg, partsMsg: bundle.said, nightHold: isNight(now), enrich: bundle.rows.length ? 'pending' : 'none', enrichTries: 0 };
    this.store.put('meta', row);
    this.store.event('chat.bundle', { projectId: project.id, items: bundle.rows.length, trigger }, now);
    return row;
  },
  // 야간(00~07 KST)이면 이 항목의 알림은 아침까지 보류한다: 열린 묶음에 든 항목만
  chatBundleHeld(itemId, now = this.now()) {
    if (!isNight(now)) return false;
    return this.store.where('meta', 'kind', 'chat-bundle').some(b => b.status === 'open' && b.items.some(i => i.id === itemId));
  },
  chatBundlesOf(projectId) {
    return this.store.where('meta', 'kind', 'chat-bundle').filter(b => b.projectId === projectId).sort((a, b) => a.at - b.at).slice(-10)
      .map(({ id, at, status, trigger, items, text, textMsg, enrich }) => ({ id, at, status, trigger, text, ...(textMsg ? { textMsg } : {}), enriching: enrich === 'pending', items: items.map(row => ({ n: row.n, id: row.id, title: row.title, letters: letterTable(row) })) }));
  }
};
