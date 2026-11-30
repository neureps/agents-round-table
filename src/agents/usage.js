// Provider-reported counts only. Missing values and unknown aggregation scopes
// remain unknown; cached/reasoning breakdowns are never added twice.
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const own = (o,k) => Object.prototype.hasOwnProperty.call(o,k);
const field = (o,...keys) => {
  for(const k of keys) if(own(o,k)) return count(o[k]);
  return null;
};
export function normalizeUsage(raw, { provider=null, route=null, scope='unknown', provenance='reported' } = {}) {
  const result={provider,route,scope,provenance,status:'unknown',input:null,output:null,cacheRead:null,cacheWrite:null,total:null};
  if(!raw || typeof raw!=='object' || Array.isArray(raw))return result;
  const explicit=field(raw,'total_tokens','totalTokens');
  if(provider==='codex'){
    result.input=field(raw,'input_tokens');result.output=field(raw,'output_tokens');
    result.cacheRead=field(raw,'cached_input_tokens');result.cacheWrite=field(raw,'cache_write_input_tokens');
    if(result.cacheRead!==null && result.input!==null && result.cacheRead>result.input)return result;
    if(explicit!==null)result.total=explicit;
    else if(result.input!==null && result.output!==null)result.total=result.input+result.output;
  }else if(provider==='claude'){
    result.input=field(raw,'input_tokens');result.output=field(raw,'output_tokens');
    result.cacheRead=field(raw,'cache_read_input_tokens');result.cacheWrite=field(raw,'cache_creation_input_tokens');
    if(explicit!==null)result.total=explicit;
    else if([result.input,result.output,result.cacheRead,result.cacheWrite].every(v=>v!==null))
      result.total=result.input+result.output+result.cacheRead+result.cacheWrite;
  }else if(provider==='gemini'){
    result.input=field(raw,'input_tokens');result.output=field(raw,'output_tokens');
    if(explicit!==null)result.total=explicit;
  }else if(provider==='antigravity'){      // 호출 하나의 단계 사용량 합(providers/antigravity.js addUsage). total_tokens는 입력+출력이고 캐시 읽기는 따로다
    result.input=field(raw,'input_tokens');result.output=field(raw,'output_tokens');result.cacheRead=field(raw,'cache_read_tokens');
    if(explicit!==null)result.total=explicit;
  }else if(explicit!==null){result.total=explicit;result.provenance='explicit-total';}
  if(result.total!==null && !Number.isSafeInteger(result.total))result.total=null;
  result.status=result.total!==null?'measured':[result.input,result.output,result.cacheRead,result.cacheWrite].some(v=>v!==null)?'partial':'unknown';
  return result;
}
