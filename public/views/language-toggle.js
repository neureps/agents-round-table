// 상단 막대의 「한 / EN」 단추: 누르면 그 언어로 고정하고(설정의 「브라우저 언어 따르기」는 풀린다) 쓰던 것을 지킨 채 화면을 다시 연다.
import { t, currentLocale, keepLocale } from '../i18n/index.js';
import { toast, sendsPending } from '../shared/api.js';
import { $ } from '../shared/format.js';
import { ui } from '../ui.js';
import { SWITCH_KEY, captureInputs, captureScroll, hasChosenFiles, readSaved, restoreInputs } from '../lib/language-switch.js';
import { openSheet, sheetOpen } from './sheet.js';

export function setupLanguageToggle(doc = document) {
  const group = doc.querySelector('#language-toggle');
  if (!group) return;
  for (const button of group.querySelectorAll('[data-language]')) button.setAttribute('aria-pressed', String(button.dataset.language === currentLocale()));
  let waiting = false;
  group.addEventListener('click', async event => {
    const next = event.target.closest('[data-language]')?.dataset.language;
    if (!next || waiting) return;
    if (next === currentLocale()) { history.replaceState(null, '', keepLocale(next));return; }      // 같은 언어: 고정만 한다
    if (sendsPending()) { toast(t('settings.language.waitSend'));waiting = true;while (sendsPending()) await new Promise(r => setTimeout(r, 200));waiting = false; }
    try {
      sessionStorage.setItem(SWITCH_KEY, JSON.stringify({ inputs: captureInputs(doc), scroll: captureScroll(doc), files: hasChosenFiles(doc),
        view: ui.currentView, project: ui.selectedProject ?? null, run: ui.selectedRun ?? null, remoteOnly: ui.remoteOnly === true, sheet: !$('#workspace').hidden && sheetOpen() }));
    } catch { /* 저장하지 못해도 전환은 한다 */ }
    history.replaceState(null, '', keepLocale(next));
    location.reload();
  });
}
// 화면을 연 뒤 한 번: 전환 전의 화면으로 되돌린다. view는 core.js의 화면 바꾸기(로그인 화면에서는 없다).
export async function restoreAfterSwitch(view = null, doc = document) {
  let saved = null;
  try { saved = readSaved(sessionStorage); } catch { return; }
  if (!saved) return;
  if (view && saved.view) { ui.selectedProject = saved.project;ui.selectedRun = saved.run;ui.remoteOnly = saved.remoteOnly;view(saved.view); }
  if (view && saved.sheet) openSheet();
  await restoreInputs(doc, saved);
  if (saved.files) toast(t('settings.language.files'));
}
