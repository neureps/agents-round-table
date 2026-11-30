import { t } from '../i18n/index.js';
// Small, session-specific DOM updates. Stable actions keep browser hover, focus and details state.
const rendered = new WeakMap();
function syncAttrs(old, fresh, keepOpen = false) {
  for (const attr of [...old.attributes]) if ((!keepOpen || attr.name !== 'open') && !fresh.hasAttribute(attr.name)) old.removeAttribute(attr.name);
  for (const attr of fresh.attributes) if ((!keepOpen || attr.name !== 'open') && old.getAttribute(attr.name) !== attr.value) old.setAttribute(attr.name, attr.value);
}
function actionKey(node) {
  if (node.tagName === 'BUTTON') return [...node.attributes].find(a => a.name.startsWith('data-') && !['data-to', 'data-terminal-held'].includes(a.name))?.name;
  if (node.tagName === 'DETAILS') return node.dataset.adv;
  return node.tagName;
}
function syncActions(old, fresh) {
  const kept = new Map([...old.children].map(node => [actionKey(node), node]));
  let cursor = old.firstElementChild;
  for (const incoming of [...fresh.children]) {
    const key = actionKey(incoming), existing = kept.get(key), node = existing?.tagName === incoming.tagName ? existing : incoming;
    if (existing) kept.delete(key);
    if (node !== incoming) {
      syncAttrs(node, incoming, node.tagName === 'DETAILS');
      if (node.tagName === 'DETAILS') syncActions(node, incoming);
      else if (node.tagName === 'P' && node.firstElementChild?.tagName === 'A' && incoming.firstElementChild?.tagName === 'A') {
        syncAttrs(node.firstElementChild, incoming.firstElementChild);
        if (node.firstElementChild.textContent !== incoming.firstElementChild.textContent) node.firstElementChild.textContent = incoming.firstElementChild.textContent;
      } else if (node.textContent !== incoming.textContent) node.textContent = incoming.textContent;
    }
    if (node !== cursor) old.insertBefore(node, cursor);
    cursor = node.nextElementSibling;
  }
  for (const node of kept.values()) node.remove();
}
export function updateSessionCard(container, html) {
  const template = document.createElement('template'); template.innerHTML = html;
  const fresh = template.content.firstElementChild, old = container.firstElementChild;
  if (!old || old.dataset.sessionId !== fresh.dataset.sessionId) { container.replaceChildren(fresh); rendered.set(fresh, html); return; }
  if (rendered.get(old) === html) return;
  const info = old.firstElementChild, nextInfo = fresh.firstElementChild;
  const foldState = [...info.querySelectorAll('details')].map(d => d.open);
  const focusedSummary = document.activeElement?.tagName === 'SUMMARY' && info.contains(document.activeElement)
    ? [...info.querySelectorAll('summary')].indexOf(document.activeElement) : -1;
  if (info.innerHTML !== nextInfo.innerHTML) {
    info.innerHTML = nextInfo.innerHTML;
    [...info.querySelectorAll('details')].forEach((d, index) => { if (index < foldState.length) d.open = foldState[index]; });
    if (focusedSummary >= 0) info.querySelectorAll('summary')[focusedSummary]?.focus({ preventScroll: true });
  }
  syncActions(old.querySelector('.session-actions'), fresh.querySelector('.session-actions'));
  rendered.set(old, html);
}
export function updateAgentRows(container, rows) {
  const existing = new Map([...container.querySelectorAll(':scope > [data-agent-row]')].map(el => [el.dataset.agentRow, el]));
  const empty = container.querySelector(':scope > .agent-list-empty');
  if (rows.length) empty?.remove();
  let cursor = container.firstElementChild;
  for (const row of rows) {
    let el = existing.get(row.id); existing.delete(row.id);
    if (row.header) {      // 프로젝트 머리글
      if (!el) { el = document.createElement('h3'); el.className = 'agent-list-group';el.dataset.agentRow = row.id; }
      if (el.textContent !== row.name) el.textContent = row.name;
      if (el !== cursor) container.insertBefore(el, cursor);
      cursor = el.nextElementSibling;
      continue;
    }
    if (!el) {
      el = document.createElement('section'); el.className = 'agent-list-row'; el.dataset.agentRow = row.id;
      el.innerHTML = '<div><strong class="agent-list-name"></strong><p class="hint agent-list-meta"></p><p class="agent-list-usage"></p></div>'
        + '<button type="button" class="quiet" data-session-detail></button>';
      el.querySelector('button').textContent = t('agents.list.detail');
      el.querySelector('button').dataset.sessionDetail = row.id;
    }
    for (const [selector, text] of [['.agent-list-name', row.name], ['.agent-list-meta', row.meta], ['.agent-list-usage', row.usage]]) {
      const node = el.querySelector(selector); if (node.textContent !== text) node.textContent = text;
    }
    if (el !== cursor) container.insertBefore(el, cursor);
    cursor = el.nextElementSibling;
  }
  for (const el of existing.values()) el.remove();
  if (!rows.length && !empty) {
    const message = document.createElement('p'); message.className = 'hint agent-list-empty'; message.textContent = t('agents.list.empty');
    container.append(message);
  }
}
