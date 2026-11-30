// Transport-neutral reply excerpt rule, shared by server projections and browser rendering.
export function excerpt(text, max = 220) {
  const body = String(text ?? '').replace(/```[\s\S]*?```/g, ' ').split('\n').map(line => line.trim())
    .filter(line => line && !/^["{}[\]]/.test(line) && !/^[#>*-]{1,3}\s*$/.test(line)).join(' ').replace(/\s+/g, ' ');
  const sentences = body.match(/[^.!?。]+[.!?。]?/g) || [];
  return sentences.slice(0, 2).map(sentence => sentence.trim()).join(' ').slice(0, max);
}
