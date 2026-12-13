import {test} from 'node:test';
import assert from 'node:assert/strict';
import {connectDatabase} from '../dist/index.js';
const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
const target={engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',database:'nublox_test',security:'isolated-local',timeoutMs:15000};

live('pinned MySQL handshake, prepared statements, type fidelity, errors and rollback',async()=>{
 const db=await connectDatabase(target);
 try{
  const expected=process.env.NUBLOX_TEST_MYSQL_VERSION??'8.4';
  // MySQL 8.0 remains a legacy compatibility fixture, while maintained
  // LTS and Innovation release lines have separate qualification jobs.
  assert.match(expected,/^(?:8\.(?:0|4)|9\.7|26\.10)(?:\.[0-9]+)?$/);
  const exactPatch=expected.split('.').length===3;
  const matchesVersion=value=>value===expected||
    (typeof value==='string'&&value.startsWith(expected+(exactPatch?'-':'.')));
  assert.ok(matchesVersion(db.info.version),'native greeting reports the selected MySQL version');
  assert.equal(db.info.transport,'isolated-local');
  assert.equal(Object.hasOwn(db.info,'tls'),false);
  const basic=await db.query('SELECT ? AS label, ? AS amount, ? AS nullable',['hello',42,null]);
  assert.equal(basic.rows[0].label,'hello');assert.equal(basic.rows[0].amount,42n);
  assert.equal(basic.rows[0].nullable,null);
  const version=await db.query('SELECT VERSION() AS server_version');
  assert.ok(matchesVersion(version.rows[0].server_version),
    'SELECT VERSION() reports the selected MySQL version');
  await db.query('CREATE TEMPORARY TABLE nublox_native_test (id INT PRIMARY KEY,label VARCHAR(255),amount DECIMAL(20,5),bin VARBINARY(255))');
  await db.transaction(async tx=>{await tx.query('INSERT INTO nublox_native_test (id,label,amount,bin) VALUES (?,?,?,?)',[1,'safe','123456789.12345',Buffer.from([0,255])]);});
  await assert.rejects(db.transaction(async tx=>{await tx.query('INSERT INTO nublox_native_test (id,label) VALUES (?,?)',[2,'rollback']);throw Error('cancel transaction');}),/cancel transaction/);
  const result=await db.query('SELECT label,amount,bin FROM nublox_native_test WHERE id = ?',[1]);
  assert.equal(result.rows[0].label,'safe');assert.equal(result.rows[0].amount,'123456789.12345');
  assert.deepEqual(result.rows[0].bin,Buffer.from([0,255]));
  assert.equal((await db.query('SELECT id FROM nublox_native_test WHERE id = ?',[2])).rows.length,0);
  assert.equal((await db.query('SELECT id FROM nublox_native_test WHERE label = ?',["safe' OR 1=1 --"])).rows.length,0);
  await assert.rejects(db.query('SELECT * FROM missing_nublox_table'),e=>e.code==='DATABASE_ERROR'&&e.vendorCode>0);
  assert.equal((await db.query('SELECT ? AS again',[7])).rows[0].again,7n);
 }finally{await db.close();}assert.equal(db.closed,true);
});


live('pre-aborted operation is rejected without damaging its idle connection',async()=>{
 const db=await connectDatabase(target);
 try{
  const controller=new AbortController();
  controller.abort();
  await assert.rejects(db.query('SELECT 1',[],{signal:controller.signal}),e=>e.code==='CANCELLED');
  assert.equal(db.closed,false);
  assert.equal((await db.query('SELECT ? AS good',[17])).rows[0].good,17n);
 }finally{await db.close();}
});

live('pending operation can be cancelled promptly without interrupting active query',async()=>{
 const db=await connectDatabase(target);
 try{
  const slow=db.query('SELECT SLEEP(0.5) AS slept');
  const controller=new AbortController();
  const queued=db.query('SELECT ? AS cancelled',[1],{signal:controller.signal});
  controller.abort();
  await assert.rejects(queued,e=>e.code==='CANCELLED');
  assert.equal(db.closed,false);
  assert.equal((await slow).rows[0].slept,0n);
  assert.equal((await db.query('SELECT ? AS good',[18])).rows[0].good,18n);
 }finally{await db.close();}
});

live('in-flight cancellation aborts server I/O and prevents reuse',async()=>{
 const db=await connectDatabase(target);
 const controller=new AbortController();
 const started=Date.now();
 const pending=db.query('SELECT SLEEP(3) AS slept',[],{signal:controller.signal});
 setTimeout(()=>controller.abort(),120);
 await assert.rejects(pending,e=>e.code==='CANCELLED');
 assert.ok(Date.now()-started<2500,'cancellation must not wait for server SLEEP');
 assert.equal(db.closed,true);
 await assert.rejects(db.query('SELECT 1'),e=>e.code==='CONNECTION_CLOSED');
 await db.close();
});

live('per-operation timeout interrupts slow query and closes its connection',async()=>{
 const db=await connectDatabase(target);
 const started=Date.now();
 await assert.rejects(
   db.query('SELECT SLEEP(3) AS slept',[],{timeoutMs:150}),
   e=>e.code==='TIMEOUT'
 );
 assert.ok(Date.now()-started<2500,'deadline must interrupt network operation');
 assert.equal(db.closed,true);
 await db.close();
});

live('invalid per-operation deadline is rejected without closing session',async()=>{
 const db=await connectDatabase(target);
 try{
  await assert.rejects(db.query('SELECT 1',[],{timeoutMs:0}),e=>e.code==='INVALID_INPUT');
  assert.equal(db.closed,false);
  assert.equal((await db.query('SELECT 1 AS valid')).rows[0].valid,1n);
 }finally{await db.close();}
});

live('explicit close interrupts running and queued operations promptly',async()=>{
 const db=await connectDatabase(target);
 const started=Date.now();
 const slow=db.query('SELECT SLEEP(3) AS slept');
 const queued=db.query('SELECT ? AS waiting',[2]);
 await db.close();
 await assert.rejects(slow,e=>e.code==='CONNECTION_CLOSED');
 await assert.rejects(queued,e=>e.code==='CONNECTION_CLOSED');
 assert.ok(Date.now()-started<2500,'close must not wait for an active server command');
 assert.equal(db.closed,true);
 await db.close();
});

live('transaction cancellation closes ambiguous in-flight transaction',async()=>{
 const db=await connectDatabase(target);
 const controller=new AbortController();
 const operation=db.transaction(async tx=>{
   await tx.query('SELECT SLEEP(3) AS slept');
 },{signal:controller.signal});
 setTimeout(()=>controller.abort(),100);
 await assert.rejects(operation,e=>e.code==='CANCELLED');
 assert.equal(db.closed,true);
 await db.close();
});

live('ordinary transaction callback error rolls back and keeps session healthy',async()=>{
 const db=await connectDatabase(target);
 try{
  await assert.rejects(db.transaction(async()=>{throw Error('application rejected');}),/application rejected/);
  assert.equal(db.closed,false);
  assert.equal((await db.query('SELECT ? AS value',[8])).rows[0].value,8n);
 }finally{await db.close();}
});


live('duplicate MySQL aliases return every value in order without silent overwrites',async()=>{
 const db=await connectDatabase(target);
 try{
  const result=await db.query(
    'SELECT ? AS item, ? AS item, ? AS `item#2`, ? AS item, ? AS `__proto__`, ? AS `__proto__`',
    [11,22,33,44,55,66]
  );
  assert.deepEqual(result.columns.map(col=>col.name),
    ['item','item','item#2','item','__proto__','__proto__']);
  assert.deepEqual(result.columnKeys,
    ['item','item#3','item#2','item#4','__proto__','__proto__#2']);
  assert.deepEqual(result.rowValues,[[11n,22n,33n,44n,55n,66n]]);
  assert.deepEqual(result.columnKeys.map(k=>result.rows[0][k]),result.rowValues[0]);
  assert.equal(Object.getPrototypeOf(result.rows[0]),null);
  assert.equal(db.closed,false);
  assert.equal((await db.query('SELECT ? AS fine',[7])).rows[0].fine,7n);
 }finally{await db.close();}
});

live('joined duplicate field names preserve physical origin metadata and position',async()=>{
 const db=await connectDatabase(target);
 try{
  await db.query('CREATE TEMPORARY TABLE nublox_join_columns (id INT PRIMARY KEY, value VARCHAR(12))');
  await db.query('CREATE TEMPORARY TABLE nublox_join_columns_b (id INT PRIMARY KEY, value VARCHAR(12))');
  await db.query('INSERT INTO nublox_join_columns (id,value) VALUES (?,?)',[7,'first']);
  await db.query('INSERT INTO nublox_join_columns_b (id,value) VALUES (?,?)',[7,'first']);
  const result=await db.query(`SELECT a.id, b.id, a.value, b.value
    FROM nublox_join_columns AS a JOIN nublox_join_columns_b AS b ON a.id=b.id`);
  assert.deepEqual(result.columns.map(c=>c.name),['id','id','value','value']);
  assert.deepEqual(result.columns.map(c=>c.originalName),['id','id','value','value']);
  assert.deepEqual(result.columns.map(c=>c.table),['a','b','a','b']);
  assert.deepEqual(result.columnKeys,['id','id#2','value','value#2']);
  assert.deepEqual(result.rowValues,[[7,7,'first','first']]);
  assert.equal(result.rows[0]['id#2'],7);
  assert.equal(result.rows[0]['value#2'],'first');
  const empty=await db.query('SELECT id, id FROM nublox_join_columns WHERE id = ?',[999]);
  assert.deepEqual(empty.rowValues,[]);
  assert.deepEqual(empty.columnKeys,['id','id#2']);
 }finally{await db.close();}
});

live('native large text row remains intact and bounded, oversized result fails closed',async()=>{
 const db=await connectDatabase(target);
 try{
  const text='Ωé🚀'.repeat(180000);
  const result=await db.query('SELECT ? AS payload',[text]);
  assert.equal(result.rowValues[0][0],text);
  assert.equal(result.rows[0].payload,text);
  assert.equal(db.closed,false);
 }finally{await db.close();}
 const bounded=await connectDatabase(target);
 try{
  await assert.rejects(
    bounded.query('SELECT REPEAT(?,?) AS payload',['a',36_000_000]),
    error=>error instanceof Error
  );
  assert.equal(bounded.closed,true,'Oversized incoming result must destroy session');
 }finally{await bounded.close();}
});


live('native MySQL 8.4 round trips inbound and outbound logical messages beyond one frame',async()=>{
 const db=await connectDatabase({...target,timeoutMs:30000});
 const length=17_000_000;
 try{
   const value='m'.repeat(length);
   const upload=await db.query('SELECT OCTET_LENGTH(?) AS bytes_received',[value]);
   assert.equal(upload.rows[0].bytes_received,BigInt(length),
     'COM_STMT_EXECUTE must fragment the outbound 17 MB parameter');
   const download=await db.query('SELECT REPEAT(?,?) AS large_value',['r',length]);
   assert.equal(download.rows[0].large_value.length,length);
   assert.equal(download.rows[0].large_value[0],'r');
   assert.equal(download.rows[0].large_value.at(-1),'r');
   assert.equal(db.closed,false,'a fragmented result must not desynchronise the session');
   assert.equal((await db.query('SELECT ? AS followup',[77])).rows[0].followup,77n);
 }finally{await db.close();}
});
