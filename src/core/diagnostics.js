import { isMsg } from '../../public/i18n/index.js';
// 비밀값(토큰, 키, 비밀번호, 쿠키, 이메일 등)만 [redacted]로 바꾼다. 길이를 자르거나 줄바꿈을 바꾸지 않아 본문은 그대로 보존된다.
// bounded: 명령 원문처럼 뒷부분이 보여야 하는 글에 쓴다 — Authorization·Cookie 값은 한 덩어리(따옴표 또는 공백 전까지)만 가리고 줄 끝까지 지우지 않는다.
// PEM 블록: BEGIN을 찾으면 짝이 맞는 END까지(없으면 끝까지) 한 번만 훑는다(정규식이 BEGIN마다 끝까지 다시 훑는 제곱 시간을 막는다).
function maskPem(text) {
  const BEGIN = /-----BEGIN [A-Z0-9 ]+-----/y, END = /-----END [A-Z0-9 ]+-----/y;
  let out = '', last = 0, from = text.indexOf('-----BEGIN ');
  while (from !== -1) {
    BEGIN.lastIndex = from;
    const head = BEGIN.exec(text);
    if (!head) {
      from = text.indexOf('-----BEGIN ', from + 1);
      continue;
    }
    let close = text.indexOf('-----END ', from + head[0].length), end = -1;
    while (close !== -1) {
      END.lastIndex = close;
      const tail = END.exec(text);
      if (tail) {
        end = close + tail[0].length;
        break;
      }
      close = text.indexOf('-----END ', close + 1);
    }
    out += `${text.slice(last, from)}[redacted-pem]`;
    last = end === -1 ? text.length : end;      // 짝이 없으면 BEGIN부터 끝까지 가린다
    if (end === -1) break;
    from = text.indexOf('-----BEGIN ', last);
  }
  return out + text.slice(last);
}
// 키 이름 규칙은 SECRET·PASS·PWD·KEY·TOKEN·PAT·CREDENTIAL이 들어간 이름의 NAME=값(공백 16자까지)과 authToken·sig·signature를 본다. 이름이 이 말들을 하나도 쓰지 않으면 가리지 못한다.
// 한도 밖의 동작(알려진 한계): URL 비밀번호 256자·키 이름 뒤 공백 16자·mysql 앞 옵션 1000자·메일 로컬 512자·JWT 머리 512자/본문 65536자를 넘으면 그 부분은 가리지 못할 수 있다.
// 중첩된 PEM(BEGIN A 안의 BEGIN B)은 첫 END까지만 가리고, 소문자 header(-----begin ...)는 PEM으로 보지 않는다. 이 한도는 서버를 멈추지 않으려는 선택이다.
// 메일 주소: '@'마다 앞뒤를 한도 안에서만 확장한다(긴 한 덩어리 글에서 정규식의 제곱 시간을 막는다). 로컬 부분 512자·도메인 253자까지.
const LOCAL = /[\w.+-]/, DOMAIN = /[\w.-]{1,253}\.[A-Za-z]{2,}/y;
function maskEmails(text) {
  if (!text.includes('@')) return text;
  let out = '', last = 0;
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    let start = at;
    while (start > last && at - start < 512 && LOCAL.test(text[start - 1])) start--;
    if (start === at) continue;
    DOMAIN.lastIndex = at + 1;      // slice 없이 그 자리에서 맞춘다
    const found = DOMAIN.exec(text);
    if (!found) continue;
    out += `${text.slice(last, start)}[redacted-email]`;
    last = at + 1 + found[0].length;
    at = last - 1;
  }
  return out + text.slice(last);
}
// 키 이름 뒤의 값: 이름과 구분자 사이의 공백은 16자까지만 본다(긴 공백에서 정규식이 제곱 시간이 되는 것을 막는다).
const KEY_NAME = '(?:[A-Z0-9_]{0,40}(?:SECRET|PASS(?:WORD|WD)?|PWD|KEY|TOKEN|PAT|CREDENTIAL)S?|api[-_ ' +
  ']?key|token|password|secret|cookie|authToken|sig|signature)';
const KEY_VALUE = new RegExp(`(${KEY_NAME}\\s{0,16}["']?\\s{0,16}[:=]\\s{0,16}["']?)[^\\s"',;&]+`, 'gi');
export function maskSecrets(value, { bounded = false } = {}) {
  const masked = maskPem(String(value))
    // 따옴표로 묶인 플래그 값(--api-key "two words", --token='a b')은 따옴표째 전체를 가린다. 아래의 한 단어 규칙보다 먼저 와야 한다.
    .replace(/(--(?:password|passwd|pass|token|secret|api-key|apikey|auth)(?:\s+|=))(?:"[^"]*"|'[^']*')/gi, '$1[redacted]')
    .replace(/Bearer\s+[^\s"',;]+/gi, 'Bearer [redacted]')
    .replace(bounded ? /((?:authorization|set-cookie|cookie)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:Basic|Digest|Token)\s+[^\s"';|&]+|[^\s"';|&]+)/gi
      : /((?:authorization|set-cookie|cookie)["']?\s*[:=]\s*)[^\r\n]+/gi, '$1[redacted]')
    // PEM 블록은 맨 앞의 maskPem이 처리한다(BEGIN~END 전체, 짝이 없으면 끝까지).
    .replace(/(\bbootstrap\s*[:=]\s*["']?)[^\s"',;&#]+/gi, '$1[redacted]')      // 로그인 링크의 #bootstrap=<토큰>
    .replace(/\bsk-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{1,512}(?:\.[A-Za-z0-9_-]{0,65536}){1,4}/g, '[redacted]')
    .replace(KEY_VALUE, '$1[redacted]')
    .replace(/([a-z][a-z0-9+.-]{0,40}:\/\/)[^\s/@]{0,256}:[^\s/@]{1,256}@/gi, '$1[redacted]@')      // 스킴과 무관하게 ://user:pass@ (사용자 정보에는 /가 들어갈 수 없다)
    // 명령줄 형태: --password hunter2 처럼 공백으로 구분된 플래그 값(= 형태는 위에서 이미 가린다), -u/--user user:pass 자격, mysql 계열의 -pSECRET.
    .replace(/(--(?:password|passwd|pass|token|secret|api-key|apikey|auth)\s+)(?!-)\S+/gi, '$1[redacted]')
    .replace(/((?:^|\s)(?:-u|--user)(?:\s+|=))[^\s:]+:\S+/g, '$1[redacted]')
    .replace(/(\bmysql\w*\b[^\n]{0,1000}?\s-p)\S+/gi, '$1[redacted]')
    // 널리 알려진 토큰 접두(앞뒤 문맥 없이 값 자체로 알아본다).
    .replace(/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g, '[redacted]')      // 결제 서비스 키
    .replace(/\bglpat-[A-Za-z0-9_-]{16,}/g, '[redacted]')
    .replace(/\bnpm_[A-Za-z0-9]{30,}/g, '[redacted]')
    .replace(/\bX-Amz-(?:Signature|Credential|Security-Token)=[^\s&"']+/gi, 'X-Amz-[redacted]')      // 서명된 주소의 서명·자격
    .replace(/(docker\s+login\b[^\n]{0,200}?\s(?:-p|--password)(?:\s+|=))\S+/gi, '$1[redacted]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, '[redacted]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted]')
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[redacted]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, '[redacted]');
  return maskEmails(masked);
}

// 진단·로그·화면 오류에 쓰는 짧은 한 줄 문구: 비밀값을 가리고 제어 문자를 공백으로 바꾸고 1600자로 자른다.
export function diagnosticMessage(value) {
  return maskSecrets(value || '알 수 없는 오류').replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').slice(0, 1600);
}

// 화면 오류의 「키 + 값」도 문장과 같은 가림을 거친다: 값 속 문자열마다 diagnosticMessage를 적용한다. 가린 결과가 문장과 어긋나면 화면은 문장을 그대로 보인다.
export const maskMessage = msg => ({ k: msg.k, a: msg.a.map(arg => (typeof arg === 'string' ? (arg ? diagnosticMessage(arg) : arg) : isMsg(arg) ? maskMessage(arg) : arg)) });
