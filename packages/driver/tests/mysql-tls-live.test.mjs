import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {connectDatabase,listMysqlColumns,listMysqlTables,streamMysqlText} from '../dist/index.js';
import {F,T} from '../dist/vendors/mysql/protocol/primitives.js';
import {assertNumericDomains} from './fixtures/numeric-domains.mjs';
import {assertUnicodeAndBinaryBoundaries} from './fixtures/unicode-binary-boundaries.mjs';
import {assertTemporalBoundaries} from './fixtures/temporal-boundaries.mjs';
import {assertWireRowStatus} from './fixtures/replacement-eof-wire.mjs';

const live=process.env.NUBLOX_LIVE_MYSQL_TLS==='1'?test:test.skip;
const tlsPort=Number(process.env.MYSQL_TLS_PORT||3307);
const username=process.env.MYSQL_USER||'root';
const password=process.env.MYSQL_PASSWORD||'test-password';
const expectedVersion=process.env.NUBLOX_TEST_MYSQL_VERSION||'8.4.11';
// Only the explicitly pinned certificate-verified fixtures are TLS-qualified.
// In plaintext cross-version jobs these tests are skipped, so their separate
// server-version matrix must not be rejected by the TLS-only entrypoint.
if(process.env.NUBLOX_LIVE_MYSQL_TLS==='1'&&
   !['8.0.44','8.4.11','8.4.13','9.7.4'].includes(expectedVersion))
  throw Error('Unqualified MySQL TLS test version');

function trustedTarget() {
  return {
    engine:'mysql',host:'127.0.0.1',port:tlsPort,
    user:username,password,database:'nublox_test',
    security:'verified-tls',serverName:'localhost',
    ca:readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8'),
    timeoutMs:12000
  };
}

live('verified MySQL TLS: trusted CA, hostname, authenticated session and prepared query',async()=>{
  const target=trustedTarget();
  const session=await connectDatabase(target);
  try{
    assert.equal(session.info.transport,'verified-tls');
    assert.equal(session.negotiatedFlags&F.DEPRECATE_EOF,F.DEPRECATE_EOF);
    assert.equal(session.negotiatedFlags&F.SESSION_TRACK,F.SESSION_TRACK);
    assert.ok(session.info.capabilities.includes('mysql.protocol.session-track'));
    assert.ok(session.info.capabilities.includes('mysql.protocol.replacement-eof'));
    assert.ok(Object.isFrozen(session.info.capabilities));
    assert.ok(session.info.version===expectedVersion||
      session.info.version.startsWith(expectedVersion+'-'),
      'Authenticated MySQL server does not match pinned TLS image');
    assert.equal(session.info.authPlugin,'caching_sha2_password');
    const result=await session.query('SELECT ? AS greeting, ? AS number',['TLS connected',42]);
    assert.equal(result.rows[0].greeting,'TLS connected');
    assert.equal(result.rows[0].number,42n);

    const tlsInfo=session.info.tls;
    assert.ok(Object.isFrozen(session.info)&&tlsInfo&&Object.isFrozen(tlsInfo));
    const status=await session.queryText(
      "SHOW SESSION STATUS WHERE Variable_name IN ('Ssl_version','Ssl_cipher')"
    );
    const native=Object.fromEntries(status.rowValues);
    const cipher=session.socket.getCipher();
    assert.equal(tlsInfo.protocol,native.Ssl_version);
    assert.equal(cipher.name,native.Ssl_cipher);
    assert.match(tlsInfo.cipherSuite,/^TLS_[A-Z0-9_]+$/);
    assert.equal(tlsInfo.cipherSuite,cipher.standardName);
    assert.deepEqual(Object.keys(tlsInfo).sort(),['cipherSuite','protocol']);
  }finally{
    await session.close();
  }
  assert.equal(session.closed,true);
});

live('verified MySQL TLS accepts an IPv4 certificate identity and rejects a different IP',async()=>{
  const {serverName,...target}=trustedTarget();
  const session=await connectDatabase(target);
  try{
    assert.equal(session.info.transport,'verified-tls');
    const result=await session.query('SELECT ? AS value',[42]);
    assert.equal(result.rows[0].value,42n);
  }finally{await session.close();}
  await assert.rejects(connectDatabase({...target,serverName:'127.0.0.2'}),error=>error?.code==='TLS_FAILED');
});

live('an explicit TLSv1.3 minimum applies to direct and pooled MySQL sessions',async()=>{
  const {createDatabasePool}=await import('../dist/index.js');
  const target={...trustedTarget(),minTlsVersion:'TLSv1.3'};
  const session=await connectDatabase(target);
  try{
    assert.equal(session.info.tls.protocol,'TLSv1.3');
    assert.deepEqual((await session.queryText('SELECT 1')).rowValues,[[1n]]);
  }finally{await session.close();}
  const pool=createDatabasePool(target,{maxConnections:1});
  try{
    await pool.withConnection(async lease=>{
      assert.equal(lease.info.tls.protocol,'TLSv1.3');
      assert.deepEqual((await lease.queryText('SELECT 1')).rowValues,[[1n]]);
    });
  }finally{await pool.close();}
  await assert.rejects(connectDatabase({...target,serverName:'mismatch.invalid'}),
    {code:'TLS_FAILED'});
});

live('verified MySQL TLS preserves exact scalars in text, prepared, and cursor results',async()=>{
  const session=await connectDatabase(trustedTarget());
  try{
    assert.equal(session.info.transport,'verified-tls');
    assert.ok(session.info.version===expectedVersion||
      session.info.version.startsWith(expectedVersion+'-'));
    await session.queryText(`CREATE TEMPORARY TABLE nbx_tls_scalars (
      id INT PRIMARY KEY,
      wide_integer BIGINT UNSIGNED,
      exact_amount DECIMAL(65,30),
      elapsed TIME(6),
      bits BIT(9),
      small_integer SMALLINT,
      label VARCHAR(32) CHARACTER SET utf8mb4,
      payload VARBINARY(8),
      day_value DATE,
      signed_tail BIGINT
    )`);
    const maxUnsigned=18446744073709551615n;
    const amount='-12345678901234567890123456789012345.012345678901234567890123456789';
    const elapsed='-26:03:04.123456';
    const minSigned=-9223372036854775808n;
    await session.query("INSERT INTO nbx_tls_scalars VALUES (1,?,?,?,b'100000001',?,?,?,?,?)",
      [maxUnsigned,amount,elapsed,-32768,'café',Buffer.from([0,255]),'2024-02-29',minSigned]);
    await session.query("INSERT INTO nbx_tls_scalars VALUES (2,?,?,NULL,NULL,?,NULL,?,NULL,?)",
      [0n,'0.000000000000000000000000000000',0,Buffer.alloc(0),minSigned]);
    await session.queryText("INSERT INTO nbx_tls_scalars VALUES (3,NULL,NULL,NULL,NULL,NULL,'',NULL,'2024-02-29',0)");
    await session.queryText('INSERT INTO nbx_tls_scalars (id) VALUES (4)');

    const select='SELECT wide_integer,exact_amount,elapsed,bits,small_integer,label,payload,day_value,signed_tail FROM nbx_tls_scalars';
    const text=await session.queryText(select+' ORDER BY id');
    const prepared=await session.query(select+' WHERE id >= ? ORDER BY id',[1]);
    const expected=[
      [maxUnsigned,amount,elapsed,Buffer.from([1,1]),-32768,'café',Buffer.from([0,255]),'2024-02-29',minSigned],
      // The binary result bitmap starts at bit two. The label and payload
      // columns straddle its byte boundary and exchange NULL positions.
      [0n,'0.000000000000000000000000000000',null,null,0,null,Buffer.alloc(0),null,minSigned],
      [null,null,null,null,null,'',null,'2024-02-29',0n],
      [null,null,null,null,null,null,null,null,null]
    ];
    assert.deepEqual(text.rowValues,expected);
    assert.deepEqual(prepared.rowValues,expected);

    const connection=(await session.queryText('SELECT CONNECTION_ID() AS id')).rows[0].id;
    const fetchSizes=[];
    const send=session.stream.send;
    session.stream.send=function(packet,...args){
      if(packet[0]===0x1c)fetchSizes.push(packet.readUInt32LE(5));
      return send.call(this,packet,...args);
    };
    try{
      // Read the all-NULL row first so the final partial batch has mixed values.
      const cursorSql=select+' WHERE id >= ? ORDER BY id = 4 DESC, id';
      const rows=await session.withCursor(cursorSql,[1],async cursor=>{
        const values=[];
        for await(const row of cursor)values.push(row.values);
        return values;
      },{fetchSize:3});
      assert.deepEqual(rows,[expected[3],...expected.slice(0,3)]);
      assert.deepEqual(fetchSizes,[3,3]);
    }finally{session.stream.send=send;}
    assert.equal((await session.queryText('SELECT CONNECTION_ID() AS id')).rows[0].id,connection);
  }finally{
    await session.close();
  }
});

live('verified MySQL TLS preserves temporal boundaries and NULL in text and prepared results',async()=>{
  const session=await connectDatabase(trustedTarget());
  try{
    assert.equal(session.info.transport,'verified-tls');
    assert.ok(session.info.version===expectedVersion||
      session.info.version.startsWith(expectedVersion+'-'));
    await assertTemporalBoundaries(session);
  }finally{await session.close();}
});

live('verified MySQL TLS preserves MEDIUMINT, YEAR and finite floating-point results',async()=>{
  const session=await connectDatabase(trustedTarget());
  try{
    assert.equal(session.info.transport,'verified-tls');
    assert.ok(session.info.version===expectedVersion||
      session.info.version.startsWith(expectedVersion+'-'));
    await assertNumericDomains(session);
  }finally{await session.close();}
});

live('verified MySQL TLS preserves exact JSON and NULL distinctions in text, prepared, and cursor results',async()=>{
  const session=await connectDatabase(trustedTarget());
  try{
    assert.equal(session.info.transport,'verified-tls');
    assert.ok(session.info.version===expectedVersion||
      session.info.version.startsWith(expectedVersion+'-'));
    await session.queryText('CREATE TEMPORARY TABLE nbx_tls_json (id INT PRIMARY KEY, document JSON)');
    const document='[9007199254740993, -9223372036854775808, 18446744073709551615, "café", null]';
    const insert='INSERT INTO nbx_tls_json VALUES (?,?)';
    for(const [id,value] of [document,'null','"null"',null].entries())
      await session.query(insert,[id,value]);

    const select='SELECT document, CAST(document AS CHAR CHARACTER SET utf8mb4) AS server_text FROM nbx_tls_json';
    const expected=[
      [document,document],['null','null'],['"null"','"null"'],[null,null]
    ];
    const results=[
      await session.queryText(select+' ORDER BY id'),
      await session.query(select+' WHERE id >= ? ORDER BY id',[0])
    ];
    for(const result of results){
      assert.equal(result.columns[0].type,T.JSON);
      assert.deepEqual(result.rowValues,expected);
    }
    // The exact-integer document is the only row in the final fetch batch.
    const rows=await session.withCursor(select+' WHERE id >= ? ORDER BY id = 0, id',[0],async cursor=>{
      assert.equal(cursor.columns[0].type,T.JSON);
      const values=[];
      for await(const row of cursor)values.push(row.values);
      return values;
    },{fetchSize:3});
    assert.deepEqual(rows,[...expected.slice(1),expected[0]]);
    assert.deepEqual((await session.query(select+' WHERE id = ?',[0])).rowValues,[expected[0]]);
  }finally{await session.close();}
});

live('verified MySQL TLS preserves leading U+FEFF and binary value boundaries',async()=>{
  const session=await connectDatabase(trustedTarget());
  try{
    assert.equal(session.info.transport,'verified-tls');
    assert.ok(session.info.version===expectedVersion||
      session.info.version.startsWith(expectedVersion+'-'));
    await assertUnicodeAndBinaryBoundaries(session);
  }finally{await session.close();}
});

live('verified MySQL TLS: untrusted CA fails closed',async()=>{
  const target={...trustedTarget(),ca:readFileSync(process.env.NUBLOX_TLS_OTHER_CA_FILE,'utf8')};
  await assert.rejects(connectDatabase(target),error=>error?.code==='TLS_FAILED');
});

live('verified MySQL TLS: mismatched server identity fails closed',async()=>{
  const target={...trustedTarget(),serverName:'not-localhost.invalid'};
  await assert.rejects(connectDatabase(target),error=>error?.code==='TLS_FAILED');
});

live('verified MySQL TLS: no trusted CA fails closed',async()=>{
  const {ca,...target}=trustedTarget();
  await assert.rejects(connectDatabase(target),error=>error?.code==='TLS_FAILED');
});

live('verified MySQL TLS: invalid credentials fail without exposing password',async()=>{
  const secret='NUBLOX_NEVER_LOG_THIS_PASSWORD_4917';
  const target={...trustedTarget(),password:secret};
  await assert.rejects(connectDatabase(target),error=>{
    assert.equal(error?.code,'DATABASE_ERROR');
    assert.ok(error.vendorCode>0);
    assert.ok(!String(error.message).includes(secret),'Never return credentials in an authentication error');
    return true;
  });
});

live('TLS-required MySQL rejects attempted plaintext connection',async()=>{
  const t=trustedTarget();
  const target={...t,security:'isolated-local'};
  delete target.ca;
  delete target.serverName;
  await assert.rejects(connectDatabase(target),error=>error instanceof Error);
});

live('TLS connections recover after rejected certificate and authentication attempts',async()=>{
  const target=trustedTarget();
  for(let i=0;i<3;i++){
    await assert.rejects(connectDatabase({...target,serverName:'mismatch.invalid'}),error=>error?.code==='TLS_FAILED');
    const session=await connectDatabase(target);
    try{
      const rows=(await session.query('SELECT ? AS round_trip',[i])).rows;
      assert.equal(rows[0].round_trip,BigInt(i));
    }finally{await session.close();}
  }
});


live('verified TLS cancellation drops affected socket; a new secured session succeeds',async()=>{
  const target=trustedTarget();
  const db=await connectDatabase(target);
  const controller=new AbortController();
  const pending=db.query('SELECT SLEEP(3) AS slept',[],{signal:controller.signal});
  setTimeout(()=>controller.abort(),120);
  await assert.rejects(pending,error=>error?.code==='CANCELLED');
  assert.equal(db.closed,true);
  await db.close();

  const fresh=await connectDatabase(target);
  try{
    assert.equal(fresh.info.transport,'verified-tls');
    assert.equal((await fresh.query('SELECT ? AS recovered',[73])).rows[0].recovered,73n);
  }finally{await fresh.close();}
});


live('verified-TLS pooled connections retain encryption and clear session state',async()=>{
 const {createDatabasePool}=await import('../dist/index.js');
 const pool=createDatabasePool(trustedTarget(),{maxConnections:1});
 try{
  let firstTls;
  const first=await pool.withConnection(async lease=>{
   assert.equal(lease.info.transport,'verified-tls');
   firstTls=lease.info.tls;
   assert.ok(firstTls&&Object.isFrozen(firstTls));
   const id=(await lease.query('SELECT CONNECTION_ID() AS id')).rows[0].id;
   await lease.query('SET @nublox_tls_pool_marker = 9');
   return id;
  });
  const second=await pool.withConnection(async lease=>{
   assert.equal(lease.info.tls,firstTls);
   assert.equal((await lease.query('SELECT @nublox_tls_pool_marker AS marker')).rows[0].marker,null);
   const status=await lease.query(
    "SELECT VARIABLE_VALUE AS cipher FROM performance_schema.session_status WHERE VARIABLE_NAME = 'Ssl_cipher'"
   );
   assert.ok(status.rows[0].cipher.length>0);
   return (await lease.query('SELECT CONNECTION_ID() AS id')).rows[0].id;
  });
  assert.equal(first,second,'verified TLS socket should be reused, not silently downgraded');
 }finally{await pool.close();}
});

live('pool queue rejects overload and recovers on the active MySQL TLS connection',async()=>{
 const {createDatabasePool}=await import('../dist/index.js');
 const pool=createDatabasePool(trustedTarget(),{maxConnections:1,maxPendingAcquisitions:2});
 const release=Promise.withResolvers();
 const entered=Promise.withResolvers();
 const activeSignal=new AbortController();
 const waiterSignal=new AbortController();
 const held=pool.withConnection(async lease=>{
  const id=(await lease.queryText('SELECT CONNECTION_ID()')).rowValues[0][0];
  entered.resolve(id);
  await release.promise;
  assert.deepEqual((await lease.queryText('SELECT CONNECTION_ID()')).rowValues,[[id]]);
 },{signal:activeSignal.signal});
 // If the fixture fails before entry, surface that failure without hanging.
 void held.catch(entered.reject);
 try{
  const id=await entered.promise;
  const cancelled=pool.withConnection(async()=>assert.fail('cancelled waiter received a lease'),
    {signal:waiterSignal.signal});
  const next=pool.withConnection(async lease=>(await lease.queryText('SELECT CONNECTION_ID()')).rowValues[0][0]);
  await assert.rejects(pool.withConnection(async()=>assert.fail('overloaded checkout received a lease')),
    {code:'RESOURCE_LIMIT'});
  assert.equal(pool.stats.pending,2);
  assert.equal(pool.stats.size,1);
  waiterSignal.abort();
  await assert.rejects(cancelled,{code:'CANCELLED'});
  assert.equal(pool.stats.pending,1);
  const replacement=pool.withConnection(async lease=>(await lease.queryText('SELECT CONNECTION_ID()')).rowValues[0][0]);
  assert.equal(pool.stats.pending,2);
  activeSignal.abort();
  release.resolve();
  assert.deepEqual(await Promise.all([next,replacement]),[id,id]);
  assert.equal(pool.stats.acquireTimeouts,0);
  assert.equal(pool.stats.created,1);
 }finally{
  release.resolve();
  try{await held;}finally{await pool.close();}
 }
 assert.equal(pool.stats.size,0);
});


live('pool maximum lifetime replaces an aged MySQL TLS connection after the lease',async()=>{
 const {createDatabasePool}=await import('../dist/index.js');
 const pool=createDatabasePool(trustedTarget(),{maxConnections:1,maxConnectionLifetimeMs:1000});
 try{
  const first=await pool.withConnection(async lease=>{
   const id=(await lease.queryText('SELECT CONNECTION_ID()')).rowValues[0][0];
   await new Promise(resolve=>setTimeout(resolve,1100));
   assert.equal(pool.stats.expired,0);
   assert.deepEqual((await lease.queryText('SELECT CONNECTION_ID()')).rowValues,[[id]]);
   return id;
  });
  assert.equal(pool.stats.expired,1);
  assert.equal(pool.stats.size,0);
  const second=await pool.withConnection(async lease=>{
   assert.equal(lease.info.transport,'verified-tls');
   return (await lease.queryText('SELECT CONNECTION_ID()')).rowValues[0][0];
  });
  assert.notEqual(first,second);
  assert.equal(pool.stats.created,2);
 }finally{await pool.close();}
 assert.equal(pool.stats.size,0);
});

async function assertNativeRepertoire(db,charset,collations,unassigned=[]){
  const bytes=Buffer.from(Array.from({length:256},(_,byte)=>byte)
    .filter(byte=>!unassigned.includes(byte)));
  const literal="_"+charset+" X'"+bytes.toString('hex')+"'";
  await db.queryText("SET SESSION character_set_results='utf8mb4'");
  const reference=(await db.queryText('SELECT CONVERT('+literal+' USING utf8mb4) AS value')).rows[0].value;
  assert.equal([...reference].length,bytes.length);
  await db.queryText('SET SESSION character_set_results=NULL');
  for(const [id,name] of collations){
    const sql='SELECT '+literal+' COLLATE '+name+' AS value';
    for(const query of [()=>db.queryText(sql),()=>db.query(sql)]){
      const result=await query();
      assert.equal(result.columns[0].charset,Number(id));
      assert.deepEqual(result.rowValues,[[reference]],name);
    }
  }
}

live('Baltic collations preserve MySQL latin7 and cp1257 repertoires over verified TLS',async()=>{
 const db=await connectDatabase(trustedTarget());
 try{
  const catalogue=await db.queryText(
   "SELECT ID, COLLATION_NAME FROM INFORMATION_SCHEMA.COLLATIONS "+
   "WHERE CHARACTER_SET_NAME IN ('latin7','cp1257') ORDER BY ID"
  );
  assert.deepEqual(catalogue.rowValues.map(([id,name])=>[Number(id),name]),[
   [20,'latin7_estonian_cs'],[29,'cp1257_lithuanian_ci'],[41,'latin7_general_ci'],
   [42,'latin7_general_cs'],[58,'cp1257_bin'],[59,'cp1257_general_ci'],[79,'latin7_bin']
  ]);
  const rows=catalogue.rowValues;
  await assertNativeRepertoire(db,'latin7',rows.filter(([,name])=>name.startsWith('latin7_')));
  await assertNativeRepertoire(db,'cp1257',rows.filter(([,name])=>name.startsWith('cp1257_')),
    [0x81,0x83,0x88,0x8a,0x8c,0x90,0x98,0x9a,0x9c,0x9f,0xa1,0xa5]);
  assert.equal(db.closed,false);
 }finally{await db.close();}
});

live('CP1250, CP1251, CP1256 and Greek preserve MySQL repertoires over verified TLS',async()=>{
  const db=await connectDatabase(trustedTarget());
  try{
    const catalogue=await db.queryText(
      "SELECT ID, COLLATION_NAME, CHARACTER_SET_NAME FROM INFORMATION_SCHEMA.COLLATIONS "+
      "WHERE CHARACTER_SET_NAME IN ('cp1250','cp1251','cp1256','greek') ORDER BY ID"
    );
    for(const [charset,ids,unassigned] of [
      ['cp1250',[26,34,44,66,99],[0x81,0x83,0x88,0x90,0x98]],
      ['cp1251',[14,23,50,51,52],[0x98]],
      ['cp1256',[57,67],[0x8a,0x8f,0x98,0x9a,0x9f,0xaa,0xc0,0xff]],
      ['greek',[25,70],[0xa4,0xa5,0xaa,0xae,0xd2,0xff]]
    ]){
      const collations=catalogue.rowValues.filter(([, ,name])=>name===charset);
      assert.deepEqual(collations.map(([id])=>Number(id)),ids,charset);
      await assertNativeRepertoire(db,charset,collations,unassigned);
    }
    assert.equal(db.closed,false);
  }finally{await db.close();}
});

live('Cyrillic collations preserve the MySQL CP866 and KOI8 repertoires over verified TLS',async()=>{
  const db=await connectDatabase(trustedTarget());
  try{
    const catalogue=await db.queryText(
      "SELECT ID, COLLATION_NAME, CHARACTER_SET_NAME FROM INFORMATION_SCHEMA.COLLATIONS "+
      "WHERE CHARACTER_SET_NAME IN ('cp866','koi8r','koi8u') ORDER BY ID"
    );
    for(const [charset,ids] of [['cp866',[36,68]],['koi8r',[7,74]],['koi8u',[22,75]]]){
      const collations=catalogue.rowValues.filter(([, ,name])=>name===charset);
      assert.deepEqual(collations.map(([id])=>Number(id)),ids,charset);
      await assertNativeRepertoire(db,charset,collations);
    }
    assert.equal(db.closed,false);
  }finally{await db.close();}
});

live('DOS and Thai collations preserve MySQL repertoires over verified TLS',async()=>{
  const db=await connectDatabase(trustedTarget());
  try{
    const catalogue=await db.queryText(
      "SELECT ID, COLLATION_NAME, CHARACTER_SET_NAME FROM INFORMATION_SCHEMA.COLLATIONS "+
      "WHERE CHARACTER_SET_NAME IN ('cp850','cp852','tis620') ORDER BY ID"
    );
    for(const [charset,ids] of [['cp850',[4,80]],['cp852',[40,81]],['tis620',[18,89]]]){
      const collations=catalogue.rowValues.filter(([, ,name])=>name===charset);
      assert.deepEqual(collations.map(([id])=>Number(id)),ids,charset);
      await assertNativeRepertoire(db,charset,collations);
    }
    assert.equal(db.closed,false);
  }finally{await db.close();}
});

live('Remaining single-byte collation repertoires match MySQL over verified TLS',async()=>{
  const db=await connectDatabase(trustedTarget());
  try{
    const catalogue=await db.queryText(
      "SELECT ID, COLLATION_NAME, CHARACTER_SET_NAME FROM INFORMATION_SCHEMA.COLLATIONS "+
      "WHERE CHARACTER_SET_NAME IN ('armscii8','dec8','geostd8','hp8','keybcs2','macce','macroman','swe7') ORDER BY ID"
    );
    for(const [charset,ids,unassigned] of [
      ['armscii8',[32, 64],[]],
      ['dec8',[3, 69],[0xa4,0xa6,0xac,0xad,0xae,0xaf,0xb4,0xb8,0xbe,0xd0,0xde,0xf0,0xfe,0xff]],
      ['geostd8',[92, 93],[0x81,0x83,0x88,0x8a,0x8c,0x8d,0x8e,0x8f,0x90,0x98,0x99,0x9a,0x9c,0x9d,0x9e,0x9f,0xe6,0xe7,0xe8,0xe9,0xea,0xeb,0xec,0xed,0xee,0xef,0xf0,0xf1,0xf2,0xf3,0xf4,0xf5,0xf6,0xf7,0xf8,0xf9,0xfa,0xfb,0xfc,0xfe,0xff]],
      ['hp8',[6, 72],[0xff]],
      ['keybcs2',[37, 73],[]],
      ['macce',[38, 43],[]],
      ['macroman',[39, 53],[]],
      ['swe7',[10,82],Array.from({length:129},(_,byte)=>0x7f+byte)]
    ]){
      const collations=catalogue.rowValues.filter(([, ,name])=>name===charset);
      assert.deepEqual(collations.map(([id])=>Number(id)),ids,charset);
      await assertNativeRepertoire(db,charset,collations,unassigned);
    }
    assert.equal(db.closed,false);
  }finally{await db.close();}
});

async function assertNativeEucJapanese(charset,expectedCollations,hex,expected){
  const db=await connectDatabase(trustedTarget());
  try{
    const catalogue=await db.query(
      "SELECT ID,COLLATION_NAME FROM INFORMATION_SCHEMA.COLLATIONS "+
      "WHERE CHARACTER_SET_NAME=? ORDER BY ID",[charset]
    );
    assert.deepEqual(catalogue.rowValues.map(([id,name])=>[Number(id),name]),expectedCollations);
    const literal="_"+charset+" X'"+hex+"'";
    await db.queryText("SET SESSION character_set_results='utf8mb4'");
    const native=await db.queryText('SELECT CONVERT('+literal+' USING utf8mb4) AS value');
    assert.deepEqual(native.rowValues,[[expected]]);
    await db.queryText('SET SESSION character_set_results=NULL');
    for(const [id,name] of catalogue.rowValues){
      const sql='SELECT '+literal+' COLLATE '+name+' AS value';
      for(const result of [await db.queryText(sql),await db.query(sql)]){
        assert.equal(result.columns[0].charset,Number(id));
        assert.deepEqual(result.rowValues,native.rowValues);
      }
      const rows=[];
      const summary=await streamMysqlText(db,sql,event=>{
        if(event.kind==='metadata')assert.equal(event.columns[0].charset,Number(id));
        if(event.kind==='row')rows.push(event.values);
      });
      assert.deepEqual(rows,native.rowValues);
      assert.equal(summary.rows,1);
    }
  }finally{await db.close();}
}

live('UJIS collations preserve both MySQL character planes over verified TLS',()=>
  assertNativeEucJapanese('ujis',[[12,'ujis_japanese_ci'],[91,'ujis_bin']],
    '618EA1C6FCCBDCA1C0A1C1A1C2A1DDA1F1A1F2A2CC8FA2AF8FA2B7F5A1FEFE8FF5A18FFEFE62',
    'a｡日本\\〜‖−¢£¬˘~\ue000\ue3ab\ue3ac\ue757b'));

live('EUCJPMS collations preserve Windows Japanese extensions over verified TLS',()=>
  assertNativeEucJapanese('eucjpms',[[97,'eucjpms_japanese_ci'],[98,'eucjpms_bin']],
    '618EA1C6FCCBDCA1C0A1C1A1C2A1DDA1F1A1F2A2CCADA1ADFC8FA2AF8FA2B78FA2C38FF3F38FF3FE8FF4A18FF4FEF5A1FEFE8FF5A18FFEFE62',
    'a｡日本＼～∥－￠￡￢①∪˘～￤ⅰⅡⅢ黑\ue000\ue3ab\ue3ac\ue757b'));

live('native table storage statistics match MySQL over verified TLS',async()=>{
  const db=await connectDatabase(trustedTarget());
  const schema='nbx_catalogue_storage';
  let created=false;
  try{
    await db.queryText('CREATE DATABASE nbx_catalogue_storage CHARACTER SET utf8mb4');
    created=true;
    await db.queryText(`CREATE TABLE nbx_catalogue_storage.items (
      id INT PRIMARY KEY, label VARCHAR(40), INDEX(label)
    ) ENGINE=InnoDB COMMENT='Inventory'`);
    await db.queryText("INSERT INTO nbx_catalogue_storage.items VALUES (1,'one'),(2,'two'),(3,'three')");
    await db.queryText('CREATE VIEW nbx_catalogue_storage.v AS SELECT label FROM nbx_catalogue_storage.items');
    await db.queryText('SET SESSION information_schema_stats_expiry=97');
    const native=await db.queryText(
      "SELECT TABLE_NAME,TABLE_ROWS,DATA_LENGTH,INDEX_LENGTH,DATA_FREE "+
      "FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA='nbx_catalogue_storage' "+
      "ORDER BY CAST(TABLE_NAME AS BINARY)"
    );
    const first=await listMysqlTables(db,schema,{includeStorageStats:true,includeComments:true,limit:1});
    assert.equal(first.nextOffset,1);
    assert.equal(first.tables[0].comment,'Inventory');
    const last=await listMysqlTables(db,schema,{includeStorageStats:true,limit:1,offset:first.nextOffset});
    assert.equal(last.nextOffset,null);
    const observed=[...first.tables,...last.tables].map(entry=>{
      const {rowCountEstimate,dataLengthBytes,indexLengthBytes,dataFreeBytes}=entry.storageStats;
      return [entry.name,rowCountEstimate,dataLengthBytes,indexLengthBytes,dataFreeBytes];
    });
    assert.deepEqual(observed,native.rowValues);
    assert.ok(first.tables[0].storageStats.dataLengthBytes>0n);
    if(expectedVersion==='8.4.13')assert.deepEqual(observed[1],['v',null,null,null,null]);
    assert.deepEqual((await db.queryText('SELECT @@session.information_schema_stats_expiry')).rowValues,[[97n]]);
  }finally{
    try{if(created)await db.queryText('DROP DATABASE nbx_catalogue_storage');}
    finally{await db.close();}
  }
});

live('catalogue comments preserve Unicode with ASCII results over verified TLS',async()=>{
  const db=await connectDatabase(trustedTarget());
  const schema='nbx_catalogue_comments';
  let created=false;
  try{
    await db.queryText('CREATE DATABASE nbx_catalogue_comments CHARACTER SET utf8mb4');
    created=true;
    await db.queryText(`CREATE TABLE nbx_catalogue_comments.items (
      id INT PRIMARY KEY,
      label VARCHAR(40) COMMENT '  Résumé 東京  '
    ) COMMENT='  Épicerie 東京  '`);
    await db.queryText('CREATE VIEW nbx_catalogue_comments.v AS SELECT label FROM nbx_catalogue_comments.items');
    await db.queryText("SET SESSION character_set_results='ascii'");
    const tables=await listMysqlTables(db,schema,{includeComments:true,limit:1});
    assert.equal(tables.nextOffset,1);
    assert.deepEqual(tables.tables.map(entry=>[entry.name,entry.comment]),[['items','  Épicerie 東京  ']]);
    const last=await listMysqlTables(db,schema,{includeComments:true,limit:1,offset:tables.nextOffset});
    assert.equal(last.nextOffset,null);
    assert.deepEqual(last.tables.map(entry=>[entry.name,entry.comment]),[['v','VIEW']]);
    const columns=await listMysqlColumns(db,schema,'items',{includeComments:true});
    assert.deepEqual(columns.columns.map(entry=>[entry.name,entry.comment]),[
      ['id',''],['label','  Résumé 東京  ']
    ]);
    const view=await listMysqlColumns(db,schema,'v',{includeComments:true});
    assert.deepEqual(view.columns.map(entry=>[entry.name,entry.comment]),[['label','  Résumé 東京  ']]);
    assert.deepEqual((await db.queryText('SELECT @@session.character_set_results')).rowValues,[['ascii']]);
  }finally{
    try{if(created)await db.queryText('DROP DATABASE nbx_catalogue_comments');}
    finally{await db.close();}
  }
});

live('Unicode collation catalogue preserves native result text over verified TLS',async()=>{
  const db=await connectDatabase(trustedTarget());
  try{
    const catalogue=await db.queryText(
      "SELECT ID, COLLATION_NAME, CHARACTER_SET_NAME FROM INFORMATION_SCHEMA.COLLATIONS "+
      "WHERE CHARACTER_SET_NAME IN ('ucs2','utf16','utf16le','utf32','utf8mb3','utf8mb4') "+
      "AND ID<=323 ORDER BY ID"
    );
    const bmp='\uFEFFA\0é中\uD7FF\uE000\uFFFD';
    const supplementary='\u{10000}🚀\u{10FFFF}';
    await db.queryText('SET SESSION character_set_results=NULL');
    for(const [charset,count] of [
      ['ucs2',27],['utf16',26],['utf16le',2],['utf32',26],['utf8mb3',28],['utf8mb4',89]
    ]){
      const collations=catalogue.rowValues.filter(([, ,name])=>name===charset);
      if(expectedVersion==='8.4.13'){
        assert.equal(collations.length,count,charset);
      }else{
        assert.ok(collations.length>0,charset);
      }
      const expected=charset==='ucs2'||charset==='utf8mb3'?bmp:bmp+supplementary;
      const input="CONVERT(_utf8mb4 X'"+Buffer.from(expected).toString('hex')+"' USING "+charset+')';
      for(const [id,name] of collations){
        assert.match(name,/^[a-z0-9_]+$/);
        const sql='SELECT '+input+' COLLATE '+name+' AS value';
        for(const query of [()=>db.queryText(sql),()=>db.query(sql)]){
          const result=await query();
          assert.equal(result.columns[0].charset,Number(id),name);
          assert.deepEqual(result.rowValues,[[expected]],name);
        }
      }
    }
    assert.equal(db.closed,false);
  }finally{await db.close();}
});

live('verified TLS reusable native statement survives repeated execution and closes safely',async()=>{
  const db=await connectDatabase(trustedTarget());
  try{
    const statement=await db.prepare('SELECT ? AS secure_value');
    try{
      assert.equal(statement.parameterCount,1);
      for(let i=0;i<3;i++)
        assert.equal((await statement.execute([i])).rows[0].secure_value,BigInt(i));
    }finally{await statement.close();}
    assert.equal(statement.closed,true);
    await assert.rejects(statement.execute([4]),e=>e.code==='CONNECTION_CLOSED');
    assert.equal((await db.query('SELECT ? AS still_secure',[9])).rows[0].still_secure,9n);
  }finally{await db.close();}
});

live('verified TLS pooled prepared handles are revoked before another borrow',async()=>{
  const {createDatabasePool}=await import('../dist/index.js');
  const pool=createDatabasePool(trustedTarget(),{maxConnections:1});
  let escaped;
  let id;
  try{
    id=await pool.withConnection(async session=>{
      escaped=await session.prepare('SELECT ? AS encrypted_parameter');
      assert.equal((await escaped.execute(['yes'])).rows[0].encrypted_parameter,'yes');
      return (await session.query('SELECT CONNECTION_ID() AS id')).rows[0].id;
    });
    assert.equal(escaped.closed,true);
    await assert.rejects(escaped.execute(['no']),e=>e.code==='CONNECTION_CLOSED');
    const again=await pool.withConnection(async session=>
      (await session.query('SELECT CONNECTION_ID() AS id')).rows[0].id);
    assert.equal(again,id);
  }finally{await pool.close();}
});


live('verified TLS pool health checks keep the same encrypted MySQL connection',async()=>{
 const {createDatabasePool}=await import('../dist/index.js');
 const pool=createDatabasePool(trustedTarget(),{
  maxConnections:1,healthCheckTimeoutMs:1200,idleTimeoutMs:3000
 });
 try{
  const first=await pool.withConnection(async session=>{
    const cipher=await session.query(
      "SELECT VARIABLE_VALUE AS cipher FROM performance_schema.session_status WHERE VARIABLE_NAME = 'Ssl_cipher'"
    );
    assert.ok(cipher.rows[0].cipher.length>0);
    return (await session.query('SELECT CONNECTION_ID() AS id')).rows[0].id;
  });
  const second=await pool.withConnection(async session=>
    (await session.query('SELECT CONNECTION_ID() AS id')).rows[0].id);
  assert.equal(first,second);
  assert.equal(pool.stats.healthChecks,2);
  assert.equal(pool.stats.healthFailures,0);
  assert.equal(pool.stats.created,1);
 }finally{await pool.close();}
});


live('TLS-protected MySQL text and binary conversions preserve result types',async()=>{
 const db=await connectDatabase(trustedTarget());
 try{
   const payload=Buffer.from([0,255,128,0]);
   const value='café 🚀 Zürich';
   const result=await db.query(
     'SELECT CAST(? AS CHAR CHARACTER SET utf8mb4) AS text_value, CAST(? AS BINARY(4)) AS binary_value, CAST(? AS DECIMAL(20,6)) AS amount',
     [value,payload,'123456789.000001']
   );
   assert.equal(result.rows[0].text_value,value);
   assert.deepEqual(result.rows[0].binary_value,payload);
   assert.equal(result.rows[0].amount,'123456789.000001');
 }finally{await db.close();}
});


live('verified TLS preserves duplicate aliases and positional rows over encrypted MySQL',async()=>{
 const db=await connectDatabase(trustedTarget());
 try{
   const result=await db.query('SELECT ? AS duplicate, ? AS duplicate, ? AS flag',
     [101,202,null]);
   assert.deepEqual(result.columns.map(c=>c.name),['duplicate','duplicate','flag']);
   assert.deepEqual(result.columnKeys,['duplicate','duplicate#2','flag']);
   assert.deepEqual(result.rowValues,[[101n,202n,null]]);
   assert.equal(result.rows[0].duplicate,101n);
   assert.equal(result.rows[0]['duplicate#2'],202n);
   assert.equal(result.rows[0].flag,null);
 }finally{await db.close();}
});


live('verified TLS preserves fragmented 17 MB MySQL Classic commands and result rows',async()=>{
 const db=await connectDatabase({...trustedTarget(),timeoutMs:30000});
 const size=17_000_000;
 try{
   const sent=await db.query('SELECT OCTET_LENGTH(?) AS sent',[Buffer.alloc(size,0x78)]);
   assert.equal(sent.rows[0].sent,BigInt(size));
   const received=await db.query('SELECT REPEAT(?,?) AS encrypted_payload',['z',size]);
   assert.equal(received.rows[0].encrypted_payload.length,size);
   assert.equal(received.rows[0].encrypted_payload.slice(0,2),'zz');
   assert.equal(received.rows[0].encrypted_payload.slice(-2),'zz');
   assert.equal((await db.query('SELECT ? AS usable',[18])).rows[0].usable,18n);
 }finally{await db.close();}
});


live('verified TLS consumes the empty terminator of an exact-size prepared and cursor result frames',async()=>{
 const db=await connectDatabase({...trustedTarget(),timeoutMs:30000});
 // One binary-row header byte, one NULL bitmap byte, and a four-byte
 // length-encoded prefix bring this single column to exactly 0xffffff bytes.
 const size=0xffffff-6;
 try{
   const sql='SELECT REPEAT(?,?) AS payload';
   const parameters=['z',size];
   const expected='z'.repeat(size);
   const result=await db.query(sql,parameters);
   assert.equal(result.rowValues.length,1);
   assert.equal(result.rows[0].payload,expected);

   const fetchSizes=[];
   const send=db.stream.send;
   db.stream.send=function(packet,...args){
     if(packet[0]===0x1c)fetchSizes.push(packet.readUInt32LE(5));
     return send.call(this,packet,...args);
   };
   try{
     const rows=await db.withCursor(sql,parameters,async cursor=>{
       const values=[];
       for await(const row of cursor)values.push(row.values);
       return values;
     },{fetchSize:2});
     assert.deepEqual(rows,[[expected]]);
     assert.deepEqual(fetchSizes,[2]);
   }finally{db.stream.send=send;}
   assert.equal((await db.query('SELECT ? AS usable',[19])).rows[0].usable,19n);
 }finally{await db.close();}
});

live('verified TLS terminates an exact-size prepared command with an empty frame',async()=>{
 const db=await connectDatabase({...trustedTarget(),timeoutMs:30000});
 // The command header, one parameter's flags and type, and its
 // four-byte length prefix contribute 18 bytes before the BLOB.
 const payload=Buffer.alloc(0xffffff-18,0xa5);
 const digest=createHash('sha256').update(payload).digest('hex');
 try{
   const result=await db.query('SELECT SHA2(?,256) AS digest',[payload]);
   assert.equal(result.rows[0].digest,digest);
   assert.equal((await db.query('SELECT ? AS usable',[20])).rows[0].usable,20n);
 }finally{await db.close();}
});

live('verified TLS cursor completes exact and partial final fetch batches',async()=>{
 const db=await connectDatabase(trustedTarget());
 try{
  const sql=`SELECT CAST(number AS SIGNED) AS number FROM (
    SELECT ? AS number UNION ALL SELECT ? UNION ALL SELECT ? UNION ALL SELECT ? UNION ALL SELECT ?
  ) AS candidates WHERE number <= ? ORDER BY number`;
  for(const count of [4,5]){
   const seen=await db.withCursor(sql,[1,2,3,4,5,count],async cursor=>{
    const values=[];
    for await(const item of cursor)values.push(item.row.number);
    assert.equal(cursor.closed,true);
    return values;
   },{fetchSize:2,timeoutMs:12000});
   assert.deepEqual(seen,[1n,2n,3n,4n,5n].slice(0,count));
   assert.equal(db.closed,false);
   assert.equal((await db.query('SELECT ? AS secure',[6])).rows[0].secure,6n);
  }
 }finally{await db.close();}
});

live('verified TLS cursor preserves metadata and completes an empty result',async()=>{
 const db=await connectDatabase(trustedTarget());
 try{
  const select='SELECT CAST(? AS SIGNED) AS number WHERE ? = 1';
  const before=(await db.queryText('SELECT CONNECTION_ID() AS id')).rows[0].id;
  await db.withCursor(select,[7,0],async cursor=>{
   assert.equal(cursor.columns[0].name,'number');
   assert.equal(cursor.columns[0].type,T.LONGLONG);
   assert.equal((await cursor.next()).done,true);
   assert.equal((await cursor.next()).done,true);
  },{fetchSize:2});
  assert.deepEqual((await db.query(select,[7,1])).rowValues,[[7n]]);
  assert.equal((await db.queryText('SELECT CONNECTION_ID() AS id')).rows[0].id,before);
 }finally{await db.close();}
});

live('verified TLS pooled cursor exits early without leaking server statement',async()=>{
 const {createDatabasePool}=await import('../dist/index.js');
 const pool=createDatabasePool(trustedTarget(),{maxConnections:1});
 try{
  const first=await pool.withConnection(async session=>{
   const id=(await session.query('SELECT CONNECTION_ID() AS id')).rows[0].id;
   await session.withCursor('SELECT ? AS n UNION ALL SELECT ?',[12,13],async cursor=>{
    assert.equal((await cursor.next()).value.row.n,12n);
   },{fetchSize:1});
   return id;
  });
  const again=await pool.withConnection(async session=>
   (await session.query('SELECT CONNECTION_ID() AS id')).rows[0].id);
  assert.equal(again,first);
 }finally{await pool.close();}
});


live('verified TLS transactions reject reentrant parent work and preserve healthy socket',async()=>{
 const db=await connectDatabase(trustedTarget());
 try{
  await assert.rejects(db.transaction(async tx=>{
   assert.equal((await tx.query('SELECT ? AS initial_value',[9])).rows[0].initial_value,9n);
   await db.query('SELECT 1');
  }),e=>e.code==='INVALID_INPUT');
  const results=await db.transaction(async tx=>Promise.all([
    tx.query('SELECT ? AS value',[1]),
    tx.query('SELECT ? AS value',[2]),
    tx.query('SELECT ? AS value',[3])
  ]));
  assert.deepEqual(results.map(x=>x.rows[0].value),[1n,2n,3n]);
  assert.equal((await db.query('SELECT ? AS recovered',[91])).rows[0].recovered,91n);
 }finally{await db.close();}
});

live('verified TLS cursor callbacks cannot self-deadlock through parent session',async()=>{
 const db=await connectDatabase(trustedTarget());
 try{
  const values=await db.withCursor('SELECT ? AS n UNION ALL SELECT ?',[8,9],async cursor=>{
   await assert.rejects(db.query('SELECT 100'),e=>e.code==='INVALID_INPUT');
   const results=[];
   for await(const {row} of cursor)results.push(row.n);
   return results;
  },{fetchSize:1});
  assert.deepEqual(values,[8n,9n]);
  assert.equal((await db.query('SELECT ? AS alive',[10])).rows[0].alive,10n);
 }finally{await db.close();}
});


live('verified TLS prepared stored procedure returns every result and preserves encrypted session',async()=>{
 const db=await connectDatabase(trustedTarget());
 try{
  const sets=await db.queryResults('CALL nublox_multi_result(?)',[100]);
  assert.equal(sets.length,3);
  assert.equal(sets[0].rows[0].initial_value,100n);
  assert.equal(sets[1].rows[0].second_value,101n);
  assert.equal(sets[2].rows.length,0);
  const stmt=await db.prepare('CALL nublox_multi_result(?)');
  try{
   const repeated=await stmt.executeResults([200]);
   assert.equal(repeated[0].rows[0].initial_value,200n);
   assert.equal(repeated[1].rows[0].second_value,201n);
  }finally{await stmt.close();}
  assert.equal((await db.query('SELECT ? AS secure',[77])).rows[0].secure,77n);
 }finally{await db.close();}
});

live('verified TLS multi-result over-limit fails closed',async()=>{
 const db=await connectDatabase(trustedTarget());
 try{
  await assert.rejects(db.queryResults('CALL nublox_many_result()'),
    e=>e.code==='RESOURCE_LIMIT');
  assert.equal(db.closed,true);
 }finally{await db.close();}
});


live('verified TLS idle transport loss immediately revokes prepared statement handles',async()=>{
 const {once}=await import('node:events');
 const db=await connectDatabase(trustedTarget());
 const statement=await db.prepare('SELECT ? AS secure_value');
 try{
  const closed=once(db.socket,'close');
  db.socket.destroy();
  await closed;
  assert.equal(db.closed,true);
  assert.equal(statement.closed,true);
  await assert.rejects(db.query('SELECT 1'),e=>e.code==='CONNECTION_CLOSED');
 }finally{await db.close();}
});

live('verified TLS loss after COMMIT send reports an unknown transaction outcome without retry',async()=>{
 const db=await connectDatabase(trustedTarget());
 const stream=db.stream;
 const send=stream.send.bind(stream);
 let commits=0;
 stream.send=async bytes=>{
  const isCommit=bytes[0]===3&&bytes.subarray(1).toString('ascii')==='COMMIT AND NO CHAIN NO RELEASE';
  if(isCommit){commits++;db.socket.pause();}
  await send(bytes);
  if(isCommit)db.socket.destroy();
 };
 try{
  await assert.rejects(db.transaction(async tx=>{
   assert.equal((await tx.query('SELECT ? AS before_commit',[61])).rows[0].before_commit,61n);
  }),e=>e.code==='TRANSACTION_OUTCOME_UNKNOWN');
  assert.equal(commits,1);
  assert.equal(db.closed,true);
 }finally{await db.close();}
});

live('concurrent failed TLS logins cannot affect authenticated sessions',{timeout:20000},async()=>{
  const target=trustedTarget();
  const secret='NUBLOX_CONCURRENT_AUTH_SECRET_NEVER_ECHO_2026';
  const attempts=Array.from({length:18},(_,i)=>
    connectDatabase(i%3===0
      ?target
      :{...target,password:secret+'_'+i})
  );
  const results=await Promise.allSettled(attempts);
  const liveSessions=results.filter(result=>result.status==='fulfilled')
    .map(result=>result.value);
  try{
    assert.equal(liveSessions.length,6,'only the six valid login attempts should succeed');
    const rejected=results.filter(result=>result.status==='rejected');
    assert.equal(rejected.length,12);
    for(const result of rejected){
      const error=result.reason;
      assert.equal(error.code,'DATABASE_ERROR');
      assert.equal(error.vendorCode,1045);
      assert.equal(error.sqlState,'28000');
      assert.ok(!error.message.includes(secret),'invalid credentials cannot leak via server errors');
    }
    const values=await Promise.all(liveSessions.map((session,i)=>
      session.query('SELECT ? AS auth_isolation',[i])
    ));
    assert.deepEqual(values.map(result=>result.rows[0].auth_isolation),
      Array.from({length:6},(_,i)=>BigInt(i)));
    assert.ok(liveSessions.every(session=>session.info.transport==='verified-tls'));
  }finally{
    await Promise.all(liveSessions.map(session=>session.close()));
  }
  const fresh=await connectDatabase(target);
  try{
    assert.equal((await fresh.query('SELECT ? AS recovered',[29])).rows[0].recovered,29n);
  }finally{await fresh.close();}
});

live('verified TLS replacement EOF preserves actual row status and tracked SET notifications',async()=>{
 const session=await connectDatabase(trustedTarget());
 try{
  assert.equal(session.negotiatedFlags&F.DEPRECATE_EOF,F.DEPRECATE_EOF);
  await session.queryText('SET SESSION session_track_state_change=ON');
  assert.ok((await session.queryText('SET @nublox_tls_explicit = 1')).status&0x4000);
  const result=await assertWireRowStatus(session,()=>session.queryText('SELECT @nublox_tls_tracker := 42 AS value'));
  assert.equal(result.rows.length,1);
  assert.equal(String(result.rows[0].value),'42');
  assert.equal(String((await session.queryText('SELECT @nublox_tls_tracker AS value')).rows[0].value),'42');
  const binary=await assertWireRowStatus(session,()=>session.query('SELECT 9 AS value'));
  assert.deepEqual(binary.rowValues,[[9n]]);
  assert.deepEqual((await session.query('SELECT 7 AS intact')).rowValues,[[7n]]);
 }finally{await session.close();}
});
