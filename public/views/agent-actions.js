// 에이전트 만들기·고치기 대화상자와 폴더 고르기 버튼 동작(F5). app.js의 문서 클릭 처리기가 handle(el)을 부른다. 규칙 순서는 예전 if 사슬과 같다.
import { t } from '../i18n/index.js';
import { createClicks } from '../lib/actions.js';
import { refresh } from '../lib/bus.js';
import { api, toast } from '../shared/api.js';
import { $ } from '../shared/format.js';
import { ui } from '../ui.js';
import { browseFolder, editSession, invalidateReadiness, loadModels, newSession, openSessionModel, refreshConnections, sessionProviderStatus } from './sessions.js';

export const agentClicks = createClicks('agents')
  .on('new-session|data-create-provider', el => el.id === 'new-session' || Boolean(el.dataset.createProvider), el => { newSession(el.dataset.createProvider, el.dataset.createConnection); })
  .on('refresh-connections', el => el.id === 'refresh-connections', () => refreshConnections())
  .on('data-session-mode', el => Boolean(el.dataset.sessionMode), async el => {
    // 파일 수정 허용 켜기·끄기: 다음 전달부터 적용된다(진행 중 목표가 있으면 서버가 거절한다).
    await api(`/sessions/${el.dataset.sessionMode}/mode`, { mode: el.dataset.to });
    toast(el.dataset.to === 'workspace-write' ? t('agents.mode.allowed') : t('agents.mode.readOnlyNow'));
    await refresh();
  })
  .on('data-session-model', el => Boolean(el.dataset.sessionModel), async el => {
    await loadModels().catch(() => null);      // 모델 선택지(WO-10). 못 읽어도 직접 입력으로 바꿀 수 있다
    openSessionModel(el.dataset.sessionModel);
  })
  .on('data-edit-session', el => Boolean(el.dataset.editSession), el => { editSession(el.dataset.editSession); })
  .on('recover-session-creation', el => el.id === 'recover-session-creation', async el => {
    if (ui.sessionCreating || !ui.failedSessionCreation?.creationId) return;
    ui.sessionCreating = true;
    el.disabled = true;
    try {
      const created = await api('/session-creations/recover', { creationId: ui.failedSessionCreation.creationId });
      await refresh();
      $('#session-dialog').close();
      ui.failedSessionCreation = null;
      toast(t('agents.create.recovered', created.name));
    } catch (error) {
      $('#session-create-status').textContent = `${error.message}${error.requestId ? t('agents.create.diagnosisId', error.requestId) : ''}`;
    } finally {
      ui.sessionCreating = false;
      el.disabled = false;
      sessionProviderStatus();
    }
  })
  .on('browse-session|data-browse', el => el.id === 'browse-session' || Boolean(el.dataset.browse), async el => {
    ui.folderTarget = el.dataset.browse || '#session-cwd';
    await browseFolder($(ui.folderTarget).value || ui.state.defaultCwd);
    $('#folder-dialog').showModal();
  })
  .on('data-folder', el => Boolean(el.dataset.folder), el => browseFolder(el.dataset.folder))
  .on('select-folder', el => el.id === 'select-folder', () => {
    $(ui.folderTarget).value = ui.folderPath;
    $(ui.folderTarget).dispatchEvent(new Event('input', { bubbles: true }));      // 고른 폴더로 접수 버튼 등 입력 판정을 다시 한다
    if (ui.folderTarget === '#connect-cwd') invalidateReadiness();
    $('#folder-dialog').close();
  });
