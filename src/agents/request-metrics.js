// Counts the RT text only: provider wrappers, native history and tool traffic
// are outside this measurement. Never stores source text.
export function requestBytes(body, parts=null) {
  if(typeof body!=='string')return null;
  const total=Buffer.byteLength(body,'utf8');
  const out={version:1,total,parts:null};
  if(parts && typeof parts.base==='string' && typeof parts.memory==='string'
    && parts.base+parts.memory===body){
    const base=Buffer.byteLength(parts.base,'utf8'),memory=Buffer.byteLength(parts.memory,'utf8');
    if(base+memory===total)out.parts={base,memory};
  }
  return out;
}
