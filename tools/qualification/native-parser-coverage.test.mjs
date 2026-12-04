import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';

test('bounded coverage-guided inputs exercise each native parser offline',()=>{
  const script=fileURLToPath(new URL('./native-parser-coverage.mjs',import.meta.url));
  const output=execFileSync(process.execPath,[script,'2400'],{
    encoding:'utf8',timeout:20000,maxBuffer:64*1024
  });
  const report=JSON.parse(output);
  assert.equal(report.attempts,2400);
  assert.equal(report.maxInputBytes,96);
  assert.deepEqual(report.targets.map(x=>x.name),
    ['greeting','metadata','column count','error','OK','binary row','text row','binary exact scalars','text exact scalars',
      'tracked OK','tracked replacement EOF','prepare acknowledgement','authentication switch',
      'authentication continuation','binary row multi-byte NULL bitmap','binary calendar values']);
  for(const target of report.targets){
    assert.equal(target.accepted+target.rejected,150);
    assert.ok(target.corpusInputs>=2&&target.corpusInputs<=64,target.name);
    assert.ok(target.coveredRanges>0,target.name);
  }
});
