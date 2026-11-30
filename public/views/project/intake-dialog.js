// 새 프로젝트 접수 대화상자.
import { $ } from '../../shared/format.js';
import { api } from '../../shared/api.js';
import { refresh, view } from '../../lib/bus.js';
import { ui } from '../../ui.js';
import { intakeRequest, clearIntakeRequest } from '../intake-request.js';
import { uploadPending } from '../attachments.js';
import { t } from '../../i18n/index.js';

// 새 프로젝트 접수 양식(WO-10f): 하고 싶은 일 한 칸뿐이다.
export async function openIntake() {
  $('#intake-form').reset();
  $('#project-form').reset();
  $('#intake-status').textContent='';
  intakeCheck();
  $('#project-dialog').showModal();
  $('#intake-requirement').focus();
}

export function intakeCheck(){
  $('#intake-submit').disabled=ui.intakeSending===true||ui.attachPending>0||(!$('#intake-requirement').value.trim() && !ui.homeAttach?.length);
}
document.addEventListener('intake-attachments-change',intakeCheck);

// 새 프로젝트(WO-10f): 문장 하나만 받는다. 총괄 모델과 작업 폴더는 접수 뒤 결정함이 묻는다(공개 주소에서도 된다).
export async function submitIntake(){
  const button=$('#intake-submit');
  if(ui.intakeSending||ui.attachPending>0)return;      // 보내는 동안 입력을 바꿔도 두 번 접수하지 않는다
  ui.intakeSending=true;
  button.disabled=true;
  $('#intake-status').textContent=t('chat.intake.submitting');
  try{
    const requirement=$('#intake-requirement').value;
    const project=await api('/projects/intake/start',intakeRequest(requirement,ui.homeAttach));
    await uploadPending(project.id);
    clearIntakeRequest();      // 들고 있던 첨부를 올린다
    ui.selectedProject=project.id;
    ui.selectedRun=null;
    $('#project-dialog').close();
    await refresh();
    view('goals');
    location.hash=`#project/${project.id}/intake`;      // 접수 페이지에서 총괄 모델과 작업 폴더를 고른다
  }catch(error){
    $('#intake-status').textContent=error.message;
    throw error;
  }finally{
    ui.intakeSending=false;
    intakeCheck();
  }
}
