// 실제 Chrome을 띄우는 시험이 동시에 너무 많이 시작하면(시험 파일은 별도 프로세스로 함께 돈다) 부하에서 Chrome이 시간 안에 못 끝난다.
// 그 원인을 고친다: 프로세스 사이에서 Chrome 실행 자리를 둘로 제한하고(자리가 날 때까지 상태를 보며 기다림), 제한 시간은 자리를 잡은 뒤부터 잰다.
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const SLOTS = 2, ROOT = path.join(os.tmpdir(), `rt-chrome-slots-${os.userInfo().uid}`);
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function tryTake() {
  mkdirSync(ROOT, { recursive: true });
  for (let i = 0; i < SLOTS; i++) {
    const dir = path.join(ROOT, `slot-${i}`);
    try { mkdirSync(dir); writeFileSync(path.join(dir, 'pid'), String(process.pid)); return dir; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let owner = 0; try { owner = Number(readFileSync(path.join(dir, 'pid'), 'utf8')); } catch { /* 방금 만들어져 아직 pid가 없다 */ }
      if (owner && !alive(owner)) rmSync(dir, { recursive: true, force: true });      // 주인이 죽은 자리는 비운다
    }
  }
  return null;
}
export async function withChromeSlot(run) {
  let dir = null;
  for (const end = Date.now() + 10 * 60_000; !(dir = tryTake()); await sleep(100)) if (Date.now() > end) throw new Error('Chrome 실행 자리를 얻지 못했습니다');
  try { return await run(); } finally { rmSync(dir, { recursive: true, force: true }); }
}
// headless Chrome으로 DOM을 덤프한다. 한 번에 attemptMs(기본 30초)까지만 기다리고, 넘으면 Chrome이 띄운 하위 프로세스까지 프로세스 그룹째 끝낸 뒤(남은 프로세스가 다음 시도를 더 느리게 만든다) 다시 한다(최대 3번).
// 부팅·갱신처럼 시험과 무관한 일을 하지 않게 하는 옵션을 더한다. 시험이 실패하면 어느 시도에서 무엇이 나왔는지 오류 문구에 남긴다.
const QUIET_FLAGS = ['--lang=ko-KR', '--accept-lang=ko-KR', '--no-first-run', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps', '--disable-extensions', '--metrics-recording-only', '--no-default-browser-check'];
function attempt(chrome, args, ms) {
  return new Promise(resolve => {
    const child = spawn(chrome, [...QUIET_FLAGS, ...args], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', done = false;
    const finish = result => { if (done) return; done = true; clearTimeout(timer); try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 이미 끝남 */ } resolve({ ...result, stdout, stderr }); };
    const timer = setTimeout(() => finish({ timedOut: true }), ms);
    child.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 2_000_000) finish({ error: new Error('output too large') }); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', error => finish({ error }));
    child.on('close', code => finish({ code }));
  });
}
// 덤프가 끝났는데 시험 쪽 스크립트가 아직 결과를 쓰지 못한 경우(부하에서 가상 시간 안에 못 끝남): <pre id="result">가 있는데 내용이 아직 「waiting」이면 미완이다.
const incomplete = stdout => { const m = stdout.match(/<pre id="result">(.*?)<\/pre>/s);return Boolean(m) && m[1].trim() === 'waiting'; };
const load = () => os.loadavg().map(v => v.toFixed(1)).join('/');
export async function chromeDump(chrome, args, { attemptMs = 30_000, tries = 3 } = {}) {
  return withChromeSlot(async () => {
    const log = [];
    for (let n = 1; n <= tries; n++) {
      const started = Date.now(), loadBefore = load(), result = await attempt(chrome, args, attemptMs), took = Date.now() - started;
      if (result.error?.code === 'ENOENT') throw Object.assign(new Error('Chrome unavailable'), { code: 'ENOENT' });
      const finished = !result.timedOut && !result.error && result.code === 0;
      if (finished && !incomplete(result.stdout)) return { stdout: result.stdout, stderr: result.stderr };
      // 실패 진단: 시도 번호·종료 코드·소요 시간·그 순간 부하 평균(1/5/15분)·stderr 끝·덤프 앞부분
      const why = result.timedOut ? `timed out after ${attemptMs}ms` : result.error ? `error ${result.error.message}` : finished ? 'DOM dumped before the page finished (result still "waiting")' : `exit ${result.code}`;
      log.push(`attempt ${n}: ${why} (${took}ms, load ${loadBefore} -> ${load()}) stderr: ${result.stderr.replace(/\s+/g, ' ').slice(-300)} dump: ${result.stdout.replace(/\s+/g, ' ').slice(0, 160)}`);
      if (!result.timedOut && !result.error && !finished) break;      // 정상 종료 코드가 아닌 실패는 다시 해도 같다
      // 시간 초과·덤프가 이른 경우·실행 오류는 부하 탓일 수 있어 한 번 쉬었다가 다시 한다(남은 Chrome이 정리될 시간)
      if (n < tries) await sleep(1000 * n);
    }
    throw new Error(`headless Chrome failed: ${log.join(' | ')}`);
  });
}
