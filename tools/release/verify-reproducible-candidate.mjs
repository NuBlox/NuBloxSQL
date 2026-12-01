import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';

const args=process.argv.slice(2);
assert.equal(args.length,1,'Provide the package tarball to reproduce');
const candidate=resolve(args[0]);
assert.match(basename(candidate),/^nublox-driver-[0-9A-Za-z.+-]+\.tgz$/);
const revision=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
assert.match(revision,/^[a-f0-9]{40}$/);

const scratch=mkdtempSync(join(tmpdir(),'nublox-rebuild-'));
try{
  const source=join(scratch,'source');
  const output=join(scratch,'output');
  mkdirSync(source);
  mkdirSync(output);
  const archive=execFileSync('git',['archive',revision],{maxBuffer:16*1024*1024});
  execFileSync('tar',['-xf','-','-C',source],{input:archive});
  execFileSync('npm',['ci','--include=dev','--ignore-scripts','--no-audit','--no-fund'],
    {cwd:source,stdio:'inherit'});
  execFileSync('npm',['run','build'],{cwd:source,stdio:'inherit'});
  execFileSync('npm',['pack','--silent','--workspace','@nublox/driver','--pack-destination',output],
    {cwd:source,stdio:'inherit'});

  const original=readFileSync(candidate);
  const independent=readFileSync(join(output,basename(candidate)));
  assert.ok(original.equals(independent),'Independent MySQL driver candidate tarball differs');
  const report={
    schemaVersion:1,kind:'reproducible-driver-build',status:'passed',revision,
    package:'@nublox/driver',tarball:basename(candidate),
    sha256:createHash('sha256').update(original).digest('hex'),
    byteLength:original.length,node:process.version,
    npm:execFileSync('npm',['--version'],{encoding:'utf8'}).trim()
  };
  const filename=join(dirname(candidate),'reproducible-build.json');
  writeFileSync(filename,JSON.stringify(report,null,2)+'\n',{mode:0o600});
  console.log(JSON.stringify(report,null,2));
}finally{
  rmSync(scratch,{recursive:true,force:true});
}
