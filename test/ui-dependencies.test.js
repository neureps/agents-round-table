import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

test('UI imports introduce no new cycles and goal, session and terminal views stay outside the existing cycle',async()=>{
  async function files(dir){return (await Promise.all((await readdir(dir,{withFileTypes:true})).map(e=>e.isDirectory()?files(path.join(dir,e.name)):e.name.endsWith('.js')?[path.join(dir,e.name)]:[]))).flat();}
  const paths=await files('public'),known=new Set(paths),graph=new Map();
  for(const file of paths){const text=await readFile(file,'utf8'),edges=[];
    for(const match of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.[^"']+)["']/g)){      // 정적 import와 동적 import(`import('./x.js')`)를 모두 센다
      const target=path.normalize(path.join(path.dirname(file),match[1]));if(known.has(target))edges.push(target);
    }graph.set(file,edges);
  }
  const indices=new Map(),low=new Map(),stack=[],on=new Set(),cycles=[];
  function visit(v){indices.set(v,indices.size);low.set(v,indices.get(v));stack.push(v);on.add(v);
    for(const w of graph.get(v)){if(!indices.has(w)){visit(w);low.set(v,Math.min(low.get(v),low.get(w)));}else if(on.has(w))low.set(v,Math.min(low.get(v),indices.get(w)));}
    if(low.get(v)===indices.get(v)){const group=[];let w;do{w=stack.pop();on.delete(w);group.push(w);}while(w!==v);if(group.length>1)cycles.push(group);}
  }
  for(const file of paths)if(!indices.has(file))visit(file);
  // F3 뒤: 정적+동적 import를 모두 세도 화면 순환은 없다(화면은 core.js 대신 lib/bus.js로 refresh·view를 부른다).
  assert.deepEqual(cycles,[],JSON.stringify(cycles));
  assert.ok(cycles.every(c=>!['public/views/run.js','public/views/sessions.js','public/views/terminal.js'].some(file=>c.includes(file))));
});
