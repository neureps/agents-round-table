// 서버 API 호출, 토스트, 오류 안전 실행, 클립보드 복사.
// app.js에서 옮겼다. 함수 본문은 바꾸지 않았고, 서로 호출하는 함수는 모듈 사이에서 import로 이어진다.

import { $ } from './format.js';
import { ui } from '../ui.js';
import { t } from '../i18n/index.js';
import { localizeResponse } from './localize.js';
// action을 주면 알림을 눌렀을 때 그 함수를 실행하고 알림을 닫는다(결정 알림은 결정함 시트를 연다).
export function toast(message, error=false, action=null) {
  const el=$('#toast');
  el.textContent=message;
  el.className=`${error?'error':''}${action?' actionable':''}`.trim();
  el.setAttribute('role',error?'alert':'status');      // 오류는 바로 읽히게 alert, 그 밖은 status(D26)
  el.setAttribute('aria-live',error?'assertive':'polite');
  el.onclick=action?()=>{
    el.hidden=true;
    action();
  }:null;
  el.hidden=false;
  clearTimeout(ui.toastTimer);
  ui.toastTimer=setTimeout(()=>{el.hidden=true;},error?10000:4000);
}
export function dismissToast() {
  clearTimeout(ui.toastTimer);
  $('#toast').hidden=true;
}
// 같은 읽기(GET) 요청이 동시에 여러 번 나가면 한 번만 보내고 결과를 나눈다(D44). 먼저 부른 쪽은 원본을, 나머지는 복사본을 받는다.
// 끝난 뒤의 요청과 보내는 요청(POST 등), api()로 부르는 읽기는 합치지 않는다: 삭제 가능 여부와 대화 줄은 늘 최신이어야 한다.
export const api = (endpoint, input, method) => send(endpoint, input, method);
let sending = 0;      // 보내는 중인 요청 수(언어 전환은 끝난 뒤에 화면을 다시 연다)
export const sendsPending = () => sending;
const inflight = new Map();
export function apiShared(endpoint) {
  const key = `${ui.authGeneration ?? 0}:${endpoint}`, running = inflight.get(key);
  if (running) return running.then(result => structuredClone(result));
  const request = send(endpoint).finally(() => { if (inflight.get(key) === request) inflight.delete(key); });
  inflight.set(key, request);
  return request;
}
// 조건부 읽기: 지난번 응답의 ETag를 If-None-Match로 보내고, 서버가 304(바뀐 것 없음)를 주면 지난 본문을 그대로 돌려준다. 크고 자주 읽는 조회(목표 대화)용.
const tagged = new Map();
export async function apiRevalidated(endpoint) {
  const key = `${ui.authGeneration ?? 0}:${endpoint}`, old = tagged.get(key);
  const result = await send(endpoint, undefined, undefined, old ? { 'If-None-Match': old.tag } : {}, old);
  return structuredClone(result);
}
async function send(endpoint, input, method, extra = null, old = null) {
  let response;
  const writes=(method||(input===undefined?'GET':'POST'))!=='GET';
  if(writes)sending++;
  try{
    response=await fetch(
      `/api${endpoint}`,
      {
        method:method||(input===undefined?'GET':'POST'),
        headers:{...(input===undefined?{}:{'Content-Type':'application/json','X-CSRF-Token':ui.csrf||''}),...(extra||{})},
        body:input===undefined?undefined:JSON.stringify(input)
      }
    );
  }
  catch{
    throw new Error(t('settings.api.offline'));
  }
  finally{ if(writes)sending--; }
  if(response.status===304&&old)return old.body;
  let result,unreadable=false;
  try{ result=await response.json(); }
  catch{ unreadable=true; }      // JSON이 아닌 응답(프록시 오류 화면 등): 해석 오류 대신 상태 코드를 보인다(D22)
  if(!unreadable)localizeResponse(result);      // 서버 문장의 키(…Msg)를 화면 언어로(한국어는 그대로)
  if(unreadable){
    throw Object.assign(new Error(t('settings.api.unreadable', response.status)),{status:response.status});
  }
  if(!response.ok)
    throw Object.assign(
      new Error(result.error||t('settings.api.failed')),
      {status:response.status,requestId:result.requestId,stage:result.stage,nativeId:result.nativeId,creationId:result.creationId,
       decisions:result.decisions,confirm:result.confirm,devices:result.devices,missing:result.missing,
       ...(result.errorKo?{errorKo:result.errorKo}:{})}      // 서버 문장을 읽는 화면 코드는 한국어 원문(errorKo)을 본다
    );
  const tag=extra&&response.headers?.get?.('ETag');
  if(extra&&tag)tagged.set(`${ui.authGeneration ?? 0}:${endpoint}`,{tag,body:result});
  return result;
}
export async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
    toast(t('settings.copy.toChat'));
  }
  catch {
    toast(t('settings.copy.guideDenied'), true);
  }
}
export async function safe(action) {
  try {
    await action();
  } catch(e){
    toast(e.message,true);
  }
}
