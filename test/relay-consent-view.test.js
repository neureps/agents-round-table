import test from 'node:test';
import assert from 'node:assert/strict';
import { renderRelayConsent } from '../public/views/render-relay-consent.js';

test('local consent view shows the exact target, separate opt-ins, expiry and default-closed public audience',()=>{
  const html=renderRelayConsent({setup:{hubNodeId:'abcdefgh1234',hubName:'주관 <기기>'},grants:[]});
  assert.match(html,/주관 &lt;기기&gt;/);assert.match(html,/name="review" required/);assert.match(html,/name="confirm" required/);
  assert.match(html,/24시간/);assert.match(html,/7일/);assert.match(html,/공개 주소에서 응답 허용 \(아직 지원하지 않음\)/);
  assert.doesNotMatch(html,/checked/);assert.match(renderRelayConsent({error:'연결 안 됨'}),/연결 안 됨/);
  assert.match(renderRelayConsent({grants:[{revokedAt:1,expiresAt:Date.now()+1000}]}),/다시 공유해도 복원되지 않습니다/);
});
