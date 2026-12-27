import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readBrain} from '../home/tools.mjs';

test('brain excerpts match a full UTF-8 decode and slice after short reads, errors and replacement',t=>{
  const home=fs.mkdtempSync(join(tmpdir(),'brain-head-'));
  t.after(()=>{
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(home,{recursive:true,force:true});
  });
  const recent=join(home,'brain','views','recent.md');
  fs.mkdirSync(join(home,'brain','views'),{recursive:true});
  // The last UTF-16 unit is the high surrogate of a four-byte character.
  const data=Buffer.from('漢'.repeat(2499)+'😀'+'x'.repeat(32000));
  fs.writeFileSync(recent,data);
  const {openSync,readSync,closeSync,readFileSync}=fs;
  let watched,bytes=0,fail=false;
  t.mock.method(fs,'readFileSync',(file,...args)=>{
    const value=readFileSync(file,...args);
    if(file===recent)bytes=fs.statSync(file).size;
    return value;
  });
  t.mock.method(fs,'openSync',(file,...args)=>{
    const fd=openSync(file,...args);
    if(file===recent)watched=fd;
    return fd;
  });
  t.mock.method(fs,'readSync',(fd,buf,offset,length,position)=>{
    if(fd!==watched)return readSync(fd,buf,offset,length,position);
    if(fail&&bytes)throw Object.assign(new Error('read failed'),{code:'EIO'});
    const n=readSync(fd,buf,offset,Math.min(length,31),position);
    bytes+=n;
    return n;
  });
  t.mock.method(fs,'closeSync',fd=>{
    closeSync(fd);
    if(fd===watched)watched=undefined;
  });
  syncBuiltinESMExports();
  assert.equal(readBrain(home).brain_excerpt,data.toString('utf8').slice(0,2500));
  assert.equal(watched,undefined);
  assert.ok(bytes>0&&bytes<=7501,`read ${bytes} bytes for a 2500-unit excerpt`);

  fs.mkdirSync(join(home,'gbrain'));
  fs.writeFileSync(join(home,'gbrain','note.md'),'fallback');
  bytes=0;
  fail=true;
  assert.deepEqual(readBrain(home),{brain_source:'~/gbrain',brain_excerpt:'--- note.md\nfallback'});
  assert.equal(bytes,31);
  assert.equal(watched,undefined);

  fail=false;
  const replacement=Buffer.from([0xef,0xbb,0xbf,0x61,0xff,0xe2,0x82]);
  fs.writeFileSync(recent+'.new',replacement);
  fs.renameSync(recent+'.new',recent);
  assert.equal(readBrain(home).brain_excerpt,replacement.toString('utf8'));
  assert.equal(watched,undefined);
});
