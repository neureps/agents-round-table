// Isolated browser regression for the participant hardware selection; no real join endpoint.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fx = await openFixture({ repo });
try {
  await fx.send('Page.navigate', { url: fx.link });
  await sleep(1800);
  await fx.click('[data-view="devices"]');
  await sleep(600);
  await fx.evaluate(`(async()=>{const {ui}=await import('/ui.js');ui.mode='collaboration';ui.devicesChosen='participant';ui.discovery={state:'done',found:[],selected:null};const m=await import('/views/devices.js');await m.refreshDevices();})()`);
  await sleep(200);
  assert.equal(await fx.evaluate(`document.querySelector('[data-share-local="GPU-3080"]').checked`), false);
  assert.deepEqual(await fx.evaluate(`(async()=>(await import('/views/devices.js')).sharedLocal())()`), []);
  await fx.click('[data-share-local="GPU-3080"]');
  await fx.evaluate(`(async()=>{const {ui}=await import('/ui.js');ui.shownClient='';await (await import('/views/devices.js')).refreshDevices();})()`);
  assert.deepEqual(await fx.evaluate(`(async()=>(await import('/views/devices.js')).sharedLocal())()`), ['GPU-3080']);
  await fx.evaluate(`(()=>{const old=window.fetch;window.fetch=(url,opt)=>{if(url==='/api/join/start'){window.sentJoin=JSON.parse(opt.body);return Promise.resolve(new Response('{}',{status:200,headers:{'Content-Type':'application/json'}}));}return old(url,opt);};window.submitFixture=()=>{document.querySelector('[data-adv="join-manual"]').open=true;document.querySelector('#join-url').value='https://127.0.0.1:4321';document.querySelector('#join-fingerprint').value='a'.repeat(64);document.querySelector('#join-name').value='Fixture';document.querySelector('#join-client-form').requestSubmit();};window.submitFixture();})()`);
  await sleep(300);
  assert.deepEqual(await fx.evaluate('window.sentJoin?.shared'), ['GPU-3080']);
  await fx.evaluate(`(async()=>{const {ui}=await import('/ui.js');ui.shownClient='';await (await import('/views/devices.js')).refreshDevices();window.sentJoin=null;window.submitFixture();})()`);
  await sleep(300);
  assert.deepEqual(await fx.evaluate('window.sentJoin?.shared'), []);
  assert.deepEqual(fx.problems.filter(p => p.startsWith('exception:') || p.startsWith('http 5')), []);
  console.log('Isolated browser: default none, GPU rerender, empty request passed');
} finally {
  await fx.close();
}
