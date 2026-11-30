// 길어서 자르는 글은 낱말 경계에서 자르고 「…」을 붙인다(말 중간에서 끊기고 다음 문장이 붙어 보이지 않게). 띄어쓰기가 앞쪽 절반에만 있으면 글자 수로 자른다.
export function clipWords(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  const head = text.slice(0, max - 1), space = text[max - 1] === ' ' ? head.length : head.lastIndexOf(' ');
  return `${(space > max / 2 ? head.slice(0, space) : head).trimEnd()}…`;
}
