// Terminal actions are configured by the application and disposed on replacement.
import { t } from '../i18n/index.js';
import { armButton, disarmButton } from '../lib/confirm-button.js';
const selector='[data-terminal-open],[data-terminal-release],[data-reconnect]';
const identity=button=>button.dataset.reconnect ?? button.dataset.terminalOpen ?? button.dataset.terminalRelease;
export function createTerminalController({ document, api, refresh, toast, businessDisabled, registry = { pending:new Map(), sync:null },
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  let disposed=false;
  const armedButtons=new Set();
  function sync(){
    if(disposed)return;
    for(const button of document.querySelectorAll(selector))button.disabled=Boolean(businessDisabled(button)||registry.pending.has(identity(button)));
  }
  function disarm(button) {
    if(!armedButtons.delete(button))return;
    disarmButton(button);
  }
  function confirmRelease(button) {
    if(button.dataset.armed==='1'){disarm(button);return true;}
    armButton(button,t('agents.terminal.confirmRelease'),{action:t('common.confirm.takeBack'),setTimer,clearTimer,onCancel:()=>{armedButtons.delete(button);}});
    armedButtons.add(button);return false;
  }
  async function click(event) {
    const button=event.target.closest(selector);if(!button||disposed||button.disabled)return;
    const reconnect=button.dataset.reconnect!==undefined,opening=button.dataset.terminalOpen!==undefined,id=identity(button);
    if(!id||registry.pending.has(id)||businessDisabled(button))return;
    if((button.dataset.terminalRelease!==undefined||reconnect&&button.dataset.terminalHeld!==undefined)&&!confirmRelease(button))return;
    const token={};registry.pending.set(id,token);sync();let succeeded=false;
    try {
      await api(reconnect?`/sessions/${id}/reconnect`:`/sessions/${encodeURIComponent(id)}/terminal${opening?'':'/release'}`,{});
      if(disposed)return;succeeded=true;
      toast(reconnect?t('agents.terminal.reconnected'):opening?t('agents.terminal.opened'):t('agents.terminal.released'));
    } catch(error) { if(!disposed)toast(error.message,true); }
    finally {
      if(!disposed){try { if(!reconnect||succeeded)await refresh(); } catch(error) { if(!disposed)toast(error.message,true); }}
      if(registry.pending.get(id)===token)registry.pending.delete(id);
      (registry.sync || sync)();
    }
  }
  document.addEventListener('click',click);sync();
  return { sync, confirmRelease, dispose(){disposed=true;document.removeEventListener('click',click);for(const button of [...armedButtons])disarm(button);} };
}
const registry={pending:new Map(),sync:()=>controller?.sync()};
let controller=null;
export const syncTerminal=()=>controller?.sync();
export function configureTerminal(ports) {
  controller?.dispose();const next=createTerminalController({...ports,registry});controller=next;next.sync();
  return ()=>{next.dispose();if(controller===next)controller=null;};
}
