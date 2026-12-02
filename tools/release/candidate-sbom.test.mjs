import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {runNpm} from './npm-command.mjs';

test('SBOM describes only the installed tarball and rejects a mismatched candidate',()=>{
  const folder=mkdtempSync(join(tmpdir(),'nublox-sbom-test-'));
  try{
    const root=fileURLToPath(new URL('../../',import.meta.url));
    const filename=runNpm(['pack','--silent','--workspace','@nublox/driver','--pack-destination',folder],
      {cwd:root,encoding:'utf8'}).trim();
    const archive=join(folder,filename);
    const hash=createHash('sha256').update(readFileSync(archive)).digest('hex');
    const report=join(folder,'release-candidate.json');
    const output=join(folder,'runtime-sbom.cdx.json');
    const script=fileURLToPath(new URL('./candidate-sbom.mjs',import.meta.url));
    const generate=()=>execFileSync(process.execPath,[script,archive],{stdio:'pipe'});
    writeFileSync(report,JSON.stringify({sha256:'0'.repeat(64)}));
    assert.throws(generate,/Tarball differs/);
    assert.equal(existsSync(output),false);
    writeFileSync(report,JSON.stringify({sha256:hash}));
    generate();
    const raw=readFileSync(output,'utf8');
    const bom=JSON.parse(raw);
    // The attestation action identifies CycloneDX by these three fields.
    assert.equal(bom.bomFormat,'CycloneDX');
    assert.equal(bom.specVersion,'1.5');
    assert.match(bom.serialNumber,/^urn:uuid:[0-9a-f-]{36}$/i);
    const component=bom.metadata.component;
    assert.equal(component.name,'@nublox/driver');
    assert.deepEqual(component.hashes,[{alg:'SHA-256',content:hash}]);
    assert.deepEqual(bom.dependencies,[{ref:component['bom-ref'],dependsOn:[]}]);
    assert.ok(!raw.includes(folder)&&!raw.includes('nublox-sbom-fixture'));
  }finally{
    rmSync(folder,{recursive:true,force:true});
  }
});
