// 로그인 화면과 외부 접속 카드 갱신.
// app.js에서 옮겼다. 함수 본문은 바꾸지 않았고, 서로 호출하는 함수는 모듈 사이에서 import로 이어진다.

import { $ } from '../shared/format.js';
import { renderLoginForm } from './render-login.js';
import { accessLogin } from './access-login.js';
import { t } from '../i18n/index.js';
// Password login (only offered when the server says it is enabled). Success sets the session cookie, then the page reloads into it.
export async function showLogin(){
  const info=await (await fetch('/api/login/status')).json();
  $('#login-box').innerHTML=renderLoginForm({enabled:info.enabled,publicHost:info.public,access:info.access===true});
  if(info.access===true){
    const status=$('#access-status'),error=$('#login-error'),retry=$('#access-retry');
    const attempt=async()=>{
      error.hidden=true;
      retry.hidden=true;
      status.hidden=false;
      const result=await accessLogin();
      if(result.ok){
        location.reload();
        return;
      }
      status.hidden=true;
      error.textContent=result.message;
      error.hidden=false;
      retry.hidden=false;
    };
    retry.addEventListener('click',attempt);
    await attempt();
    return;
  }
  const form=$('#login-form');
  if(!form)return;
  form.addEventListener('submit',async event=>{
    event.preventDefault();
    const error=$('#login-error'),button=form.querySelector('button');
    error.hidden=true;
    button.disabled=true;
    try{
      const response=await fetch(
        '/api/login',
        {
          method:'POST',
          headers:{'Content-Type':'application/json'},
          body:JSON.stringify({username:$('#login-username').value,password:$('#login-password').value})
        }
      );
      const result=await response.json();
      if(!response.ok)throw new Error(result.error||t('settings.login.failed'));
      location.reload();
    }
    catch(failure){
      error.textContent=failure.message;
      error.hidden=false;
      button.disabled=false;
      $('#login-password').value='';
    }
  });
}
export { refreshExternal } from './external.js';
