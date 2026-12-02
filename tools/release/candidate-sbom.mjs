import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {runNpm} from './npm-command.mjs';

assert.equal(process.argv.length,3,'Provide exactly one unpublished tarball');
const archive=resolve(process.argv[2]);
const bytes=readFileSync(archive);
const hash=algorithm=>createHash(algorithm).update(bytes).digest('hex');
const folder=dirname(archive);
const candidate=JSON.parse(readFileSync(join(folder,'release-candidate.json'),'utf8'));
const manifest=JSON.parse(readFileSync(new URL('../../packages/driver/package.json',import.meta.url),'utf8'));
assert.equal(candidate.sha256,hash('sha256'),'Tarball differs from validated release candidate');

const cwd=mkdtempSync(join(tmpdir(),'nublox-sbom-'));
try{
  writeFileSync(join(cwd,'package.json'),JSON.stringify({name:'nublox-sbom-fixture',version:'1.0.0',private:true}));
  runNpm(['install','--offline','--ignore-scripts','--no-audit','--no-fund',archive],{cwd,stdio:'pipe'});
  const bom=JSON.parse(runNpm(['sbom','--omit=dev','--sbom-format=cyclonedx'],{cwd,encoding:'utf8'}));
  assert.equal(bom.bomFormat,'CycloneDX');
  assert.match(bom.serialNumber??'',/^urn:uuid:[0-9a-f-]{36}$/i);
  assert.equal(bom.components.length,1,'Unexpected installed runtime dependency');
  const [pkg]=bom.components;
  assert.equal(pkg.name,manifest.name);
  assert.equal(pkg.version,manifest.version);
  assert.ok(pkg.hashes.some(item=>item.alg==='SHA-512'&&item.content===hash('sha512')),
    'Installed inventory integrity does not match the candidate tarball');
  const ref=pkg['bom-ref'];
  const root=bom.metadata.component['bom-ref'];
  assert.deepEqual(bom.dependencies,[
    {ref:root,dependsOn:[ref]},{ref,dependsOn:[]}
  ],'Unexpected production dependency graph');

  const component={type:'library',name:pkg.name,version:pkg.version,purl:pkg.purl,
    'bom-ref':ref,hashes:[{alg:'SHA-256',content:hash('sha256')}]};
  const report={$schema:bom.$schema,bomFormat:bom.bomFormat,specVersion:bom.specVersion,
    serialNumber:bom.serialNumber,version:1,metadata:{tools:bom.metadata.tools,component},
    dependencies:[{ref,dependsOn:[]}]};
  writeFileSync(join(folder,'runtime-sbom.cdx.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});
}finally{
  rmSync(cwd,{recursive:true,force:true});
}
