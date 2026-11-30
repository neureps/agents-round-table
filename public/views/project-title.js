// 프로젝트 화면의 「제목 고치기」: 한 줄 120자, 공개 주소(폰)에서도 된다. 접수 페이지의 같은 편집은 intake-page.js가 한다.
import { api, toast } from '../shared/api.js';
import { $ } from '../shared/format.js';
import { ui } from '../ui.js';
import { refresh } from '../lib/bus.js';
import { t } from '../i18n/index.js';

const current = () => (ui.state?.projects || []).find(p => p.id === ui.selectedProject);
export function refreshTitle() {
  const real = Boolean(current()) && ui.selectedProject !== 'unassigned';
  $('#rename-project').hidden = !real;
  const language = $('#project-language');
  if (language) {
    language.hidden = !real;
    if (real) language.textContent = t(current().language === 'en' ? 'chat.language.en' : 'chat.language.ko');
  }
  if (!real) $('#rename-form').hidden = true;
}
$('#project-language')?.addEventListener('click', async () => {
  const next = current()?.language === 'en' ? 'ko' : 'en';
  try {
    await api(`/projects/${encodeURIComponent(ui.selectedProject)}/language`, { language: next });
    toast(t('chat.language.changed'));
  } catch (error) {
    toast(error.message, true);
  }
  await refresh();
});
$('#rename-project')?.addEventListener('click', () => {
  $('#rename-input').value = current()?.name ?? '';
  $('#rename-form').hidden = false;
  $('#rename-input').focus();
});
$('#rename-cancel')?.addEventListener('click', () => { $('#rename-form').hidden = true; });
$('#rename-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  const value = $('#rename-input').value.trim();
  if (!value) {
    toast(t('chat.title.empty'), true);
    return;
  }
  try {
    await api(`/projects/${encodeURIComponent(ui.selectedProject)}/title`, { title: value });
    $('#rename-form').hidden = true;
    toast(t('chat.title.saved'));
  } catch (error) {
    toast(error.message, true);
  }
  await refresh();
});
