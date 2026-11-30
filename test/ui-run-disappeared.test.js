import test from 'node:test';
import assert from 'node:assert/strict';

test('a vanished selected goal returns through the injected goal-list callback',async()=>{
  const before=globalThis.document;globalThis.document={addEventListener(){}};
  try {
    const { ui }=await import('../public/ui.js');const { configureRun,renderRun }=await import('../public/views/run.js');
    let returned=0;ui.state={runs:[]};ui.selectedRun='vanished';
    configureRun({renderGoals:()=>{returned++;},updateSessionOptions:()=>{},redraw:()=>{}});
    renderRun();assert.equal(ui.selectedRun,null);assert.equal(returned,1);
  } finally {if(before===undefined)delete globalThis.document;else globalThis.document=before;}
});
