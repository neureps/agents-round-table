// 상단 막대의 「한 / EN」 전환(docs/I18N.md 4절). 서버 문장은 받아 올 때 화면 언어로 풀리고 한 번만 만드는 화면 조각도 많아, 화면을 다시 연다.
// 다시 열기 전에 쓰던 입력(비밀번호·파일 칸 제외)·지금 화면·고른 프로젝트·열린 결정함·스크롤 위치를 탭 저장소에 잠깐 두고, 되돌린 뒤 지운다.
export const SWITCH_KEY = 'roundtable-language-switch';
const SKIP = new Set(['password', 'file', 'hidden', 'submit', 'button', 'reset', 'image']);
const SCROLLERS = ['.sheet-panel', '[data-chat-feed]', '.chat-feed', '#sidebar'];
const attr = value => String(value).replace(/["\\]/g, '\\$&');
// 입력 하나를 다시 찾는 선택자: id, 없으면 data-*·name을 가장 가까운 id 조상 아래에서. 같은 선택자가 여럿이면 몇 번째인지.
export function locate(el, root) {
  if (el.id) return { selector: `[id="${attr(el.id)}"]`, index: 0 };
  const own = [...el.attributes].filter(a => a.name.startsWith('data-') || a.name === 'name').map(a => `[${a.name}="${attr(a.value)}"]`).join('');
  let scope = '';
  for (let node = el.parentElement; node && !scope; node = node.parentElement) {
    if (node.id) scope = `[id="${attr(node.id)}"] `;
    else { const data = [...node.attributes].filter(a => a.name.startsWith('data-') && a.value && a.name !== 'data-html' && a.value.length < 80);
      if (data.length) scope = data.map(a => `[${a.name}="${attr(a.value)}"]`).join('') + ' '; }
  }
  const selector = `${scope}${el.tagName.toLowerCase()}${own}`;
  return { selector, index: Math.max(0, [...root.querySelectorAll(selector)].indexOf(el)) };
}
function changed(el) {
  if (el.tagName === 'SELECT') { const options = [...el.options], initial = options.findIndex(o => o.defaultSelected);return el.selectedIndex !== Math.max(0, initial); }
  if (el.type === 'checkbox' || el.type === 'radio') return el.checked !== el.defaultChecked;
  return el.value !== el.defaultValue;
}
export function captureInputs(root) {
  return [...root.querySelectorAll('input,textarea,select')]
    .filter(el => !SKIP.has(el.type) && el.id !== 'language-choice' && changed(el))
    .map(el => ({ ...locate(el, root), ...(el.type === 'checkbox' || el.type === 'radio' ? { checked: el.checked } : { value: el.value }) }));
}
// 한 번에 넣을 수 있는 것만 넣고 남은 것을 돌려준다(목록을 늦게 받는 칸은 다음에 다시).
export function applyInputs(root, entries, fire) {
  return entries.filter(entry => {
    const el = root.querySelectorAll(entry.selector)[entry.index];
    if (!el || el.disabled) return true;
    if ('checked' in entry) { if (el.checked === entry.checked) return false;el.checked = entry.checked; }
    else {
      if (el.tagName === 'SELECT' && ![...el.options].some(o => o.value === entry.value)) return true;
      if (el.value === entry.value) return false;
      el.value = entry.value;
    }
    fire(el);
    return false;
  });
}
export function captureScroll(doc) {
  return { page: doc.scrollingElement?.scrollTop || 0, areas: SCROLLERS.map(selector => ({ selector, top: doc.querySelector(selector)?.scrollTop || 0 })).filter(a => a.top) };
}
export const hasChosenFiles = root => [...root.querySelectorAll('input[type="file"]')].some(el => el.files?.length);
export function readSaved(storage) {
  try { const raw = storage.getItem(SWITCH_KEY);storage.removeItem(SWITCH_KEY);return raw ? JSON.parse(raw) : null; } catch { return null; }
}
// 되돌리기: 화면이 늦게 그려지는 칸을 위해 잠시 동안 여러 번 시도한다. 끝나면 남은 수를 돌려준다.
export async function restoreInputs(doc, saved, { tries = 40, wait = () => new Promise(r => setTimeout(r, 200)) } = {}) {
  const fire = el => { for (const type of ['input', 'change']) el.dispatchEvent(new (doc.defaultView.Event)(type, { bubbles: true })); };
  let left = saved.inputs || [];
  for (let i = 0; i < tries; i++) {
    left = applyInputs(doc, left, fire);
    const scroll = saved.scroll;
    if (scroll && i < 5) { if (doc.scrollingElement) doc.scrollingElement.scrollTop = scroll.page;for (const area of scroll.areas) { const el = doc.querySelector(area.selector);if (el) el.scrollTop = area.top; } }
    if (!left.length && i >= 4) break;
    await wait();
  }
  return left.length;
}
