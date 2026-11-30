#!/usr/bin/env node
// WO-12: Claude CLI의 승인 요청(--permission-prompt-tool)을 받는 아주 작은 MCP 서버(stdio, 의존성 없음).
// 전달마다 Claude가 새로 띄우고(--mcp-config) 전달이 끝나면 함께 끝난다. 도구 `approve`가 호출되면 라운드테이블의 로컬 엔드포인트
// (127.0.0.1 전용)에 전달마다 만든 토큰으로 묻고(둘 다 ROUNDTABLE_APPROVAL_FILE의 0600 파일에서 읽는다), 사용자가 결정함에서 답할 때까지 기다린 뒤
// Claude가 기대하는 {"behavior":"allow","updatedInput":…} 또는 {"behavior":"deny","message":…}를 텍스트로 돌려준다.
// 토큰·주소는 명령줄·환경에 두지 않고(같은 사용자의 다른 프로세스가 ps로 읽지 못하게) 어디에도 기록하지 않는다.
// 연결 실패·서버 재시작·응답 형식 오류·시간 초과는 모두 거절이고, 허용 때 돌려주는 updatedInput은 받은 입력 그대로다(화면에서 바꿀 수 없다).
import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { request as httpRequest } from 'node:http';

export const TOOL_NAME = 'approve';
export const SERVER_NAME = 'roundtable';
const WAIT_MS = 11 * 60000;      // 서버의 무응답 거절(10분)보다 조금 길게 기다린다
const deny = message => ({ behavior: 'deny', message });

const SCHEMA = {
  type: 'object',
  properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } },
  required: ['tool_name', 'input']
};

// post({tool_name, input, tool_use_id}) → {behavior, message?}. 시험이 가짜를 넣는다.
export async function handle(message, post, { english = false } = {}) {
  const say = (korean, other) => (english ? other : korean);
  const { id, method, params = {} } = message;
  const reply = result => (id === undefined ? null : { jsonrpc: '2.0', id, result });
  if (method === 'initialize') {
    return reply({ protocolVersion: params.protocolVersion || '2025-06-18', capabilities: { tools: {} },
      serverInfo: { name: 'roundtable-approval', version: '1' } });
  }
  if (method === 'ping') return reply({});
  if (method === 'tools/list') {
    return reply({ tools: [{ name: TOOL_NAME, description: 'Ask the Roundtable user to approve one tool use (this one time only).', inputSchema: SCHEMA }] });
  }
  if (method === 'tools/call') {
    if (params.name !== TOOL_NAME) return { jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown tool' } };
    const args = params.arguments || {};
    let decision;
    try {
      decision = await post({ tool_name: args.tool_name, input: args.input ?? {}, tool_use_id: args.tool_use_id });
    } catch {
      decision = deny(say('승인을 받지 못해 거절했습니다.', 'Denied: no approval could be obtained.'));
    }
    const answer = decision?.behavior === 'allow' ? { behavior: 'allow', updatedInput: args.input ?? {} }
      : deny(String(decision?.message || say('거절했습니다.', 'Denied.')).slice(0, 300));
    return reply({ content: [{ type: 'text', text: JSON.stringify(answer) }] });
  }
  if (method?.startsWith('notifications/')) return null;
  return id === undefined ? null : { jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } };
}

// 전역 fetch는 응답 머리글을 5분 넘게 기다리지 못해 끊는다(결함 88: 카드에는 10분이 남았는데 5분에 조용히 거절). 승인은 사람이 답할 때까지 기다려야 하므로 node:http로 보낸다(제한은 signal의 WAIT_MS 하나).
export const waitingFetch = (url, { method, headers, body, signal }) => new Promise((resolve, reject) => {
  const req = httpRequest(url, { method, headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }, signal }, res => {
    const parts = [];
    res.on('data', part => parts.push(part));
    res.on('error', reject);
    res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, json: async () => JSON.parse(Buffer.concat(parts).toString('utf8')) }));
  });
  req.on('error', reject);
  req.end(body);
});
export const httpPost = ({ url, token, language, fetchImpl = waitingFetch }) => async body => {
  const response = await fetchImpl(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, pid: process.pid }), signal: AbortSignal.timeout(WAIT_MS) });
  if (!response.ok) return deny(language === 'en' ? 'Denied: the approval request was not accepted.' : '승인 요청이 받아들여지지 않아 거절했습니다.');
  return response.json();
};

// 주소와 토큰은 명령줄·환경이 아니라 0600 파일(ROUNDTABLE_APPROVAL_FILE, 경로만 명령줄에 있다)에서 한 번 읽는다. 읽지 못하면 모든 요청을 거절한다.
export async function loadConnection(file, read = readFile) {
  try {
    const data = JSON.parse(await read(file, 'utf8'));
    return typeof data.url === 'string' && typeof data.token === 'string' ? data : null;
  } catch {
    return null;
  }
}

async function main() {
  const connection = await loadConnection(process.env.ROUNDTABLE_APPROVAL_FILE);
  const post = connection ? httpPost(connection) : async () => deny('승인 서버 설정이 없어 거절했습니다.');
  const lines = createInterface({ input: process.stdin });
  const write = value => value && process.stdout.write(`${JSON.stringify(value)}\n`);
  const jobs = new Set();
  lines.on('line', line => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const job = handle(message, post, { english: connection?.language === 'en' }).then(write, () => {}).finally(() => jobs.delete(job));
    jobs.add(job);
  });
  lines.on('close', () => Promise.allSettled([...jobs]).then(() => process.exit(0)));
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
