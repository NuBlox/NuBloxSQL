import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {connectDatabase} from '../../packages/driver/dist/index.js';

assert.equal(process.env.NUBLOX_LIVE_MYSQL_TLS,'1','Explicit disposable TLS fixture is required');
const versionExpected=process.env.NUBLOX_TEST_MYSQL_VERSION;
assert.ok(['8.4.13','9.7.4'].includes(versionExpected),'Pinned MySQL fixture is required');
const [mode,dir,serverDir]=process.argv.slice(2);
assert.ok(dir&&isAbsolute(dir),'An absolute host fixture directory is required');
if(mode==='--stage'){
 assert.equal(serverDir,undefined);
 process.umask(0o077);
 mkdirSync(dir,{mode:0o755});
 const openssl=(...args)=>execFileSync('openssl',args,{cwd:dir,stdio:'ignore'});
 openssl('req','-x509','-newkey','rsa:2048','-nodes','-days','2','-subj','/CN=NuBloxSQL Rotation CA',
  '-addext','basicConstraints=critical,CA:TRUE','-addext','keyUsage=critical,keyCertSign,cRLSign',
  '-keyout','ca.key','-out','ca.pem');
 openssl('req','-new','-newkey','rsa:2048','-nodes','-subj','/CN=localhost',
  '-keyout','server.key','-out','server.csr');
 writeFileSync(join(dir,'server.ext'),'basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:localhost,IP:127.0.0.1\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
 openssl('x509','-req','-in','server.csr','-CA','ca.pem','-CAkey','ca.key','-CAcreateserial',
  '-sha256','-days','2','-extfile','server.ext','-out','server.pem');
 process.exit(0);
}
assert.equal(mode,'--verify');
assert.ok(serverDir&&isAbsolute(serverDir));
const ca=readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8');
const rotated=readFileSync(join(dir,'ca.pem'),'utf8');
const target={engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_TLS_PORT),
  user:process.env.MYSQL_USER??'root',password:process.env.MYSQL_PASSWORD??'test-password',
  database:'nublox_test',security:'verified-tls',serverName:'localhost',ca};
let original,active;
const names=['ssl_ca','ssl_cert','ssl_key'];
async function configure(session,paths){
 for(const [i,name] of names.entries())await session.query('SET GLOBAL '+name+' = ?',[paths[i]]);
 await session.queryText('ALTER INSTANCE RELOAD TLS');
}
async function rejectTrust(trust){
 await assert.rejects(async()=>{
  const unexpected=await connectDatabase({...target,ca:trust});
  await unexpected.close();
 },{code:'TLS_FAILED'});
}
async function verify(trust){
 const db=await connectDatabase({...target,ca:trust});
 try{
  assert.equal(db.info.transport,'verified-tls');
  assert.ok((await db.queryText("SHOW SESSION STATUS LIKE 'Ssl_cipher'")).rows[0].Value.length);
  return db.info.version;
 }finally{await db.close();}
}
try{
 active=await connectDatabase(target);
 const version=active.info.version;
 assert.equal(version,versionExpected);
 const [paths]=(await active.queryText('SELECT @@GLOBAL.ssl_ca, @@GLOBAL.ssl_cert, @@GLOBAL.ssl_key')).rowValues;
 original=paths;
 await rejectTrust(rotated);
 const start=performance.now();
 await configure(active,['ca.pem','server.pem','server.key'].map(name=>join(serverDir,name)));
 assert.deepEqual((await active.query('SELECT 1')).rowValues,[[1n]]);
 await rejectTrust(ca);
 assert.equal(await verify(rotated),version);
 const observedMs=performance.now()-start;
 await configure(active,original);
 original=undefined;
 assert.equal(await verify(ca),version);
 await rejectTrust(rotated);
 console.log(JSON.stringify({version,transport:'verified-tls',existingSessionSurvived:true,
  newTrustAccepted:true,oldTrustRejected:true,originalTrustRestored:true,
  rotationAndVerificationMs:observedMs}));
}finally{
 try{
  if(active&&original)await configure(active,original);
 }finally{
  await active?.close();
 }
}
