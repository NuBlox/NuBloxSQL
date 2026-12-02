import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {validateExtendedMixedReport} from './extended-mixed-evidence.mjs';

const [source,revision,hours]=process.argv.slice(2);
assert.equal(process.argv.length,5,
  'Usage: node tools/qualification/verify-extended-mixed-evidence.mjs REPORT SHA 24|72');
try{
  const report=JSON.parse(readFileSync(source,'utf8'));
  console.log(JSON.stringify(validateExtendedMixedReport(report,{revision,hours}),null,2));
}catch{
  console.error('Mixed endurance evidence failed validation');
  process.exitCode=1;
}
