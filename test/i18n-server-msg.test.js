import test from 'node:test';
import assert from 'node:assert/strict';
import { CATALOGS, m, render, localized, setMsg, setLocale, isMsg } from '../public/i18n/index.js';
import { Fault, check } from '../src/core/util.js';
import { maskMessage, diagnosticMessage } from '../src/core/diagnostics.js';
import { onlyKnownKeys, publicJson, keyAllowed } from '../src/web/public-state.js';
import { localizeResponse } from '../public/shared/localize.js';

// 시험용 문장 두 개(카탈로그는 얼려 있지 않은 영역 객체를 합친 것이라, 시험은 이미 있는 키를 쓴다).
const KEY = 'work.stale';      // '최근 상태를 확인할 수 없습니다. 마지막 기록: {0}'

test('m() travels as key and values, reads as the Korean sentence, and resolves nested messages', () => {
  const msg = m(KEY, m('status.stopped'));
  assert.deepEqual(JSON.parse(JSON.stringify(msg)), { k: KEY, a: [{ k: 'status.stopped', a: [] }] });
  assert.equal(String(msg), '최근 상태를 확인할 수 없습니다. 마지막 기록: 멈춤');
  assert.equal(`${msg}`, String(msg));
  assert.equal(render(JSON.parse(JSON.stringify(msg)), 'en'), 'Cannot get the latest status. Last record: Stopped');
  assert.equal(isMsg(JSON.parse(JSON.stringify(msg))), true);
  assert.equal(isMsg('text'), false);
});

test('the screen uses the key only when its Korean text equals the stored sentence (old and changed rows keep their text)', () => {
  const row = setMsg({}, 'reason', m(KEY, 'x')), sent = JSON.parse(JSON.stringify(row));
  assert.equal(localized(sent.reason, sent.reasonMsg), sent.reason, 'Korean screen: the sentence');
  setLocale('en');
  try {
    assert.equal(localized(sent.reason, sent.reasonMsg), 'Cannot get the latest status. Last record: x');
    assert.equal(localized('다른 문장', sent.reasonMsg), '다른 문장', 'the sentence was rewritten without clearing the key');
    assert.equal(localized('옛 행', undefined), '옛 행');
    assert.equal(localized('모르는 키', { k: 'nope.key', a: [] }), '모르는 키');
  } finally { setLocale('ko'); }
});

test('a Fault made from a message keeps the Korean text and the key; plain strings work as before', () => {
  const fault = new Fault(m(KEY, 'y'), 409);
  assert.deepEqual([fault.message, fault.status, fault.msg.k], ['최근 상태를 확인할 수 없습니다. 마지막 기록: y', 409, KEY]);
  assert.throws(() => check(false, m(KEY, 'z')), error => error.msg.a[0] === 'z' && /마지막 기록: z/.test(error.message));
  const plain = new Fault('그대로');
  assert.deepEqual([plain.message, plain.msg], ['그대로', undefined]);
  check(true, m(KEY, 'unused'));
});

test('values in an error message are masked like the sentence', () => {
  const secret = 'ghp_abcdefghijklmnopqrstuvwxyz123456';
  const masked = maskMessage(m(KEY, `token ${secret}`, 3, m(KEY, secret)));
  assert.equal(JSON.stringify(masked).includes(secret), false);
  assert.equal(masked.a[1], 3);
  assert.equal(render(masked, 'ko'), diagnosticMessage(String(m(KEY, `token ${secret}`))), 'still equals the masked sentence, so the screen can use it');
});

test('public responses keep <field>Msg only next to an allowed field, and mask nothing less than the sentence', () => {
  assert.equal(keyAllowed('reason'), true);
  assert.equal(keyAllowed('reasonMsg'), true);
  assert.equal(keyAllowed('errorMsg'), true);
  assert.equal(keyAllowed('zzzUnknownMsg'), false);
  const row = { reason: 'r', reasonMsg: { k: KEY, a: ['/Users/someone/work'] }, zzzUnknownMsg: { k: KEY, a: [] }, cwd: '/Users/someone/work' };
  const out = onlyKnownKeys(publicJson(row, () => 'token'));
  assert.deepEqual(out.reasonMsg, row.reasonMsg, 'k and a survive the allow list');
  assert.equal(out.zzzUnknownMsg, undefined);
  assert.equal(out.cwd, 'token');
  assert.ok(Object.keys(CATALOGS.ko).includes(KEY));
});

test('every message key the server uses exists in both catalogs', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const walk = async dir => (await Promise.all((await readdir(dir, { withFileTypes: true })).map(e => e.isDirectory() ? walk(new URL(`${e.name}/`, dir)) : e.name.endsWith('.js') ? [new URL(e.name, dir)] : []))).flat();
  const missing = [];
  for (const file of await walk(new URL('../src/', import.meta.url))) for (const found of (await readFile(file, 'utf8')).matchAll(/\bm\('([a-z]+\.[A-Za-z0-9.]+)'/g)) if (!(found[1] in CATALOGS.ko) || !(found[1] in CATALOGS.en)) missing.push(found[1]);
  assert.deepEqual(missing, []);
});

test('responses are shown in the screen language in one place, and the Korean original stays beside them', () => {
  const body = () => JSON.parse(JSON.stringify({ items: [setMsg({ options: [setMsg({ id: 'a' }, 'label', m('status.stopped'))] }, 'title', m(KEY, 'x'))], error: String(m(KEY, 'e')), errorMsg: m(KEY, 'e'),
    notes: [String(m('status.stopped')), 'plain'], notesMsgs: [m('status.stopped'), null], reason: 'changed', reasonMsg: m('status.stopped') }));
  assert.deepEqual(localizeResponse(body()), body(), 'Korean: untouched');
  setLocale('en');
  try {
    const out = localizeResponse(body());
    assert.deepEqual([out.items[0].title, out.items[0].titleKo, out.items[0].options[0].label], ['Cannot get the latest status. Last record: x', String(m(KEY, 'x')), 'Stopped']);
    assert.equal(out.error, 'Cannot get the latest status. Last record: e');
    assert.deepEqual([out.notes, out.notesKo], [['Stopped', 'plain'], ['멈춤', 'plain']]);
    assert.equal(out.reason, 'changed');
    assert.equal(localizeResponse(null), null);
  } finally { setLocale('ko'); }
});
