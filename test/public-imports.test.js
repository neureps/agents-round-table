import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

// 화면 모듈은 서로의 함수를 import로만 쓴다. 호출하는데 import도 선언도 없으면 브라우저에서 그 줄에 닿을 때 ReferenceError가 난다
// (project.js의 refresh가 그랬다: 결정함에 답한 뒤 화면 갱신이 빠졌다). 서버 없이 소스만 읽어 잡는다.
const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'public');
async function sources(dir = root, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) await sources(file, out);
    else if (file.endsWith('.js')) out.push(file);
  }
  return out;
}
const escape = name => name.replace(/\$/g, '\\$');
// 주석과 템플릿 문자열의 글자는 지운다(코드 안의 ${…}는 남긴다).
const strip = text => text.replace(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g, token => {
  if (token.startsWith('//') || token.startsWith('/*')) return token.replace(/[^\n]/g, ' ');
  return token.startsWith('`') ? token.replace(/[^${}\n]/g, ' ') : token;
});

export function findMissingImports(files) {
  const exported = new Map();
  for (const [file, text] of files) {
    for (const match of text.matchAll(/export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/g)) exported.set(match[1], file);
    for (const match of text.matchAll(/export\s*\{([^}]*)\}/g)) {
      for (const part of match[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop();
        if (name) exported.set(name, file);
      }
    }
  }
  const missing = [];
  for (const [file, text] of files) {
    const code = strip(text);
    const injected = new Set([...code.matchAll(/function\s+[\w$]+\s*\(\s*(?:[\w$]+\s*,\s*)*\{([^}]*)\}/g)]
      .flatMap(match => match[1].split(',').map(part => part.trim().match(/^([\w$]+)(?:\s*=.*)?$/)?.[1]).filter(Boolean)));
    for (const [name, from] of exported) {
      if (from === file) continue;
      if (!new RegExp(`(?<![\\w$.])${escape(name)}\\s*\\(`).test(code)) continue;
      const declared = new RegExp(`(?:function\\*?|const|let|var|class)\\s+${escape(name)}\\b|import[^;]*[{,\\s]${escape(name)}[\\s,}]`
        + `|[(,]\\s*${escape(name)}\\s*(?:[,)=]|=>)`);
      const method = new RegExp(`^\\s*(?:async\\s+)?${escape(name)}\\s*\\([^)]*\\)\\s*\\{`, 'm');
      if (!declared.test(code) && !injected.has(name) && !method.test(code)) missing.push(`${path.relative(root, file)} calls ${name} (exported by ${path.relative(root, from)}) without importing it`);
    }
  }
  return missing;
}

test('every screen module imports the functions of other screen modules that it calls', async () => {
  const files = [];
  // 언어 카탈로그(i18n/ko·en)는 화면 코드가 아니라 문장 모음이다: 「time (…)」 같은 영어 문장이 함수 호출로 읽힌다.
  for (const file of (await sources()).filter(f => !/[\\/]i18n[\\/](ko|en)[\\/]/.test(f))) files.push([file, await readFile(file, 'utf8')]);
  assert.ok(files.length > 20, 'the screen modules were found');
  assert.deepEqual(findMissingImports(files), []);
});

test('the check does catch a missing import (the project.js refresh case)', () => {
  const core = ['/p/core.js', 'export async function refresh() {}\nexport function view() {}'];
  const missing = ['/p/views/a.js', "import { view } from '../core.js';\nexport async function go() { try { view('x'); } finally { await refresh(); } }"];
  const fine = ['/p/views/b.js', "import { refresh, view } from '../core.js';\nexport async function go() { view('x'); await refresh(); }"];
  const local = ['/p/views/c.js', 'export function go(refresh) { return refresh(); }'];
  const found = findMissingImports([core, missing, fine, local]);
  assert.equal(found.length, 1);
  assert.match(found[0], /calls refresh/);
});

test('the check recognizes explicit controller ports and object methods while still rejecting an unbound alias',()=>{
  const core=['/p/core.js','export function refresh() {}\nexport function renderManualBody() {}'];
  const injected=['/p/controllers/manual.js','export function create({ refresh, renderManualBody }) { refresh(); renderManualBody(); }'];
  const method=['/p/controllers/refresh.js','const controller = {\n refresh() { return 1; }\n};'];
  const alias=['/p/controllers/broken.js','export function create({ refresh: reload }) { refresh(); }'];
  const defaultObject=['/p/controllers/default.js','export function run(options = { refresh }) { refresh(); }'];
  const secondBinding=['/p/controllers/binding.js','export function render(run, { refresh = () => {} } = {}) { refresh(); }'];
  assert.deepEqual(findMissingImports([core,injected,method,secondBinding]),[]);
  assert.match(findMissingImports([core,defaultObject])[0],/calls refresh/);
  const found=findMissingImports([core,alias]);assert.equal(found.length,1);assert.match(found[0],/calls refresh/);
});


test('line comments containing block delimiters do not consume subsequent imports',()=>{
 const core=['/p/core.js','export function api() {}\nexport function toast() {}'];
 const valid=['/p/views/push.js',"// endpoints /api/push/* are used here\nimport {api, toast} from '../core.js';\nexport function run(){api();toast();}"];
 const missing=['/p/views/missing.js',"// endpoints /api/push/* are used here\nimport {api} from '../core.js';\nexport function run(){api();toast();}"];
 assert.deepEqual(findMissingImports([core,valid]),[]);assert.match(findMissingImports([core,missing])[0],/calls toast/);
});
