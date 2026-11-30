import { spawn } from 'node:child_process';

// No shell or global kills: only the owned child/process group is stopped.
export function execute(command, args, { cwd, input = '', timeoutMs = 60000, goalRemaining, maxBytes = 1024 * 1024, onLine, signal, env, settleMs = 10000, exitGraceMs = 3000 } = {}) {
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve({ code: null, stdout: '', stderr: '', spawned: false, reason: 'cancelled' });
      return;
    }
    if (goalRemaining && goalRemaining()<=0) {
      resolve({code:null,stdout:'',stderr:'',spawned:false,reason:'timeout'});return;
    }
    let child, timer, killTimer, stdout = '', stderr = '', buffer = '', bytes = 0, spawned = false, reason = null;
    let finished = false, settleTimer = null, exitTimer = null, forced = false;
    const kill = signal => {
      if (process.platform !== 'win32' && Number.isSafeInteger(child?.pid)) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {}
      }
      child?.kill(signal);
    };
    const stop = why => {
      if (finished || reason) return;
      reason = why;
      kill('SIGTERM');
      killTimer = setTimeout(() => {
        // A leader can exit while its descendant still holds our output pipes open.
        if (!finished && (process.platform !== 'win32' || (child?.exitCode === null && child?.signalCode === null))) kill('SIGKILL');
      }, 1500);
      killTimer.unref();
    };
    const abort = () => stop('cancelled');
    const done = (code, error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(killTimer);clearTimeout(settleTimer);clearTimeout(exitTimer);
      signal?.removeEventListener('abort', abort);
      if (buffer && !reason) {
        try {
          onLine?.(buffer);
        } catch {
          reason = 'invalid_event';
        }
      }
      if (forced) { for (const stream of [child?.stdout, child?.stderr, child?.stdin]) { try { stream?.destroy(); } catch { /* 이미 닫힘 */ } } }
      resolve({ code: forced && settleTimer && !reason ? 0 : code, stdout, stderr, spawned, reason: reason || (error ? error.code || 'spawn_error' : null), ...(forced ? { forced: true } : {}) });
    };
    // 최종 결과를 받은 뒤에도 프로세스가 안 끝나는 경우(에이전트가 띄운 백그라운드 자식이 출력 파이프를 물고 있음): 그 CLI 프로세스(pid만, 그룹 아님)만 정리하고 전달을 닫는다. 자식은 그대로 둔다.
    const forceClose = () => {
      if (finished) return;
      forced = true;
      try { if (Number.isSafeInteger(child?.pid)) process.kill(child.pid, 'SIGTERM'); } catch { /* 이미 끝남 */ }
      const hard = setTimeout(() => { try { if (child?.exitCode === null && child?.signalCode === null) process.kill(child.pid, 'SIGKILL'); } catch { /* 이미 끝남 */ } }, 1500);
      hard.unref();
      done(child?.exitCode ?? null);
    };
    try {
      child = spawn(
        command,
        args,
        { cwd, env: env || process.env, shell: false, detached: process.platform !== 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
      );
    }
    catch (error) {
      done(null, error);
      return;
    }
    child.on('spawn', () => { spawned = true; });
    child.on('error', error => done(null, error));
    child.on('close', code => done(code));
    // 리더가 끝났는데 자손이 파이프를 물고 있으면 close가 오지 않는다: 잠시 기다린 뒤 그대로 닫는다.
    child.on('exit', () => { if (!finished) { exitTimer = setTimeout(() => { if (!finished) { forced = true; done(child.exitCode ?? null); } }, exitGraceMs); exitTimer.unref?.(); } });
    const consume = (chunk, stream) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxBytes) {
        stop('output_limit');
        return;
      }
      if (stream === 'stderr') {
        stderr += chunk;
        return;
      }
      stdout += chunk;
      if (!onLine) return;
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim()) {
          try {
            if (onLine(line) === true && !settleTimer && settleMs >= 0) { settleTimer = setTimeout(forceClose, settleMs); settleTimer.unref?.(); }
          } catch {
            stop('invalid_event');
            break;
          }
        }
      }
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => consume(chunk, 'stdout'));
    child.stderr.on('data', chunk => consume(chunk, 'stderr'));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    const deadline=Date.now()+timeoutMs;
    const arm=()=>{
      const left=Math.min(deadline-Date.now(),goalRemaining ? goalRemaining() : Infinity);
      if(left<=0){stop('timeout');return;}
      timer=setTimeout(arm,Math.min(left,2147483647));timer.unref();
    };
    arm();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}
