import { hash } from '../core/util.js';
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'
  ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
export const operationDigest=value=>hash(JSON.stringify(canonical(value)));
