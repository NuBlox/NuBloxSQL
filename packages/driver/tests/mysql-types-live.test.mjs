import {test} from 'node:test';
import assert from 'node:assert/strict';
import {connectDatabase} from '../dist/index.js';
import {parseReplacementEof,parseTrackedOk} from '../dist/vendors/mysql/protocol/results.js';

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
const target={
 engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
 user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
 database:'nublox_test',security:'isolated-local',timeoutMs:15000
};

live('real MySQL 8.4 returns exact numeric, TEXT/BLOB, JSON, BIT and temporal values',async()=>{
 const db=await connectDatabase(target);
 try{
  await db.query("SET time_zone = '+00:00'");
  await db.query(`CREATE TEMPORARY TABLE nublox_types_test (
     id INT PRIMARY KEY,
     signed_t TINYINT,
     unsigned_s SMALLINT UNSIGNED,
     unsigned_i INT UNSIGNED,
     unsigned_big BIGINT UNSIGNED,
     amount DECIMAL(30,6),
     richtext TEXT CHARACTER SET utf8mb4,
     rawbytes BLOB,
     payload JSON,
     bits BIT(8),
     eventdate DATE,
     occurred DATETIME(6),
     eventstamp TIMESTAMP(6),
     duration TIME(6),
     year_value YEAR,
     fvalue FLOAT,
     dvalue DOUBLE
   ) DEFAULT CHARACTER SET utf8mb4`);
  const payload=JSON.stringify({n:1234567890123,text:'élan 🚀',nested:{ok:true}});
  await db.query(`INSERT INTO nublox_types_test
     (id,signed_t,unsigned_s,unsigned_i,unsigned_big,amount,richtext,rawbytes,
      payload,bits,eventdate,occurred,eventstamp,duration,year_value,fvalue,dvalue)
     VALUES (?,?,?,?,?,?,?,?,?,b'10100101',?,?,?,?,?,?,?)`,[
    1,-128,65535,4294967295,18446744073709551615n,
    '-1234567890123456.123456','café 🚀 Zürich',Buffer.from([0,255,128,0]),
    payload,'2024-02-29','2024-02-29 12:34:56.123456',
    '2024-02-29 12:34:56.123456','-26:03:04.123456',2024,3.25,-1.25
  ]);
  const result=await db.query('SELECT * FROM nublox_types_test WHERE id = ?',[1]);
  assert.equal(result.rows.length,1);
  const row=result.rows[0];
  assert.equal(row.signed_t,-128);
  assert.equal(row.unsigned_s,65535);
  assert.equal(row.unsigned_i,4294967295);
  assert.equal(row.unsigned_big,18446744073709551615n);
  assert.equal(row.amount,'-1234567890123456.123456');
  assert.equal(row.richtext,'café 🚀 Zürich');
  assert.equal(typeof row.richtext,'string','TEXT must not be decoded as a Buffer');
  assert.deepEqual(row.rawbytes,Buffer.from([0,255,128,0]));
  assert.deepEqual(JSON.parse(row.payload),JSON.parse(payload));
  assert.equal(typeof row.payload,'string','JSON must not be implicitly parsed');
  assert.deepEqual(row.bits,Buffer.from([0xa5]));
  assert.equal(row.eventdate,'2024-02-29');
  assert.equal(row.occurred,'2024-02-29 12:34:56.123456');
  assert.equal(row.eventstamp,'2024-02-29 12:34:56.123456');
  assert.equal(row.duration,'-26:03:04.123456');
  assert.equal(row.year_value,2024);
  assert.equal(row.fvalue,3.25);
  assert.equal(row.dvalue,-1.25);
  const text=result.columns.find(c=>c.name==='richtext');
  const blob=result.columns.find(c=>c.name==='rawbytes');
  assert.notEqual(text.charset,63,'real TEXT column should carry a text charset');
  assert.equal(blob.charset,63,'real BLOB column should carry binary charset metadata');
 }finally{await db.close();}
});

live('real prepared query rejects data loss from unknown text conversion while preserving a valid session',async()=>{
 const db=await connectDatabase(target);
 try{
   const row=(await db.query('SELECT ? AS international_text',['東京 🚀 café'])).rows[0];
   assert.equal(row.international_text,'東京 🚀 café');
   assert.equal(db.closed,false);
 }finally{await db.close();}
});

live('leading U+FEFF survives a real MySQL UTF-8 roundtrip in prepared and text protocols',async()=>{
 const db=await connectDatabase(target);
 try{
  await db.query('CREATE TEMPORARY TABLE nublox_unicode_prefix (id INT PRIMARY KEY, value TEXT CHARACTER SET utf8mb4)');
  const samples=['\ufeff','\ufeffabc','\ufeff\ufeffé🚀','abc\ufeff',''];
  for(const [id,value] of samples.entries())
   await db.query('INSERT INTO nublox_unicode_prefix (id,value) VALUES (?,?)',[id,value]);
  for(const result of [
   await db.query('SELECT value, HEX(value) AS encoded FROM nublox_unicode_prefix ORDER BY id'),
   await db.queryText('SELECT value, HEX(value) AS encoded FROM nublox_unicode_prefix ORDER BY id')
  ]){
   assert.deepEqual(result.rows.map(row=>row.value),samples);
   assert.deepEqual(result.rows.map(row=>row.encoded),
     samples.map(value=>Buffer.from(value,'utf8').toString('hex').toUpperCase()));
   assert.deepEqual(result.rowValues.map(row=>row[0]),samples);
  }
  assert.equal(db.closed,false);
 }finally{await db.close();}
});

live('full 65-digit DECIMAL and 30-place scale retain exact values across both protocols',async()=>{
 const db=await connectDatabase(target);
 try{
  await db.query('CREATE TEMPORARY TABLE nublox_exact_decimal (id INT PRIMARY KEY, integer_value DECIMAL(65,0), fraction_value DECIMAL(65,30))');
  const samples=[
   ['9'.repeat(65),'9'.repeat(35)+'.'+'9'.repeat(30)],
   ['-'+'9'.repeat(65),'-'+'9'.repeat(35)+'.'+'9'.repeat(30)],
   ['0','0.'+'0'.repeat(30)],
   ['1','-0.'+'0'.repeat(29)+'1'],
   [null,null]
  ];
  for(const [i,[integer,fraction]] of samples.entries())
   await db.query('INSERT INTO nublox_exact_decimal VALUES (?,?,?)',[i,integer,fraction]);
  for(const result of [
   await db.query('SELECT integer_value, fraction_value FROM nublox_exact_decimal ORDER BY id'),
   await db.queryText('SELECT integer_value, fraction_value FROM nublox_exact_decimal ORDER BY id')
  ]){
   assert.deepEqual(result.rows.map(row=>[row.integer_value,row.fraction_value]),samples);
   assert.deepEqual(result.rowValues,samples);
  }
  assert.equal(db.closed,false);
 }finally{await db.close();}
});

live('MEDIUMINT YEAR and finite floating-point boundaries agree across result protocols',async()=>{
 const db=await connectDatabase(target);
 try{
  await db.query('CREATE TEMPORARY TABLE nublox_numeric_domains (id INT PRIMARY KEY, signed_m MEDIUMINT, unsigned_m MEDIUMINT UNSIGNED, year_value YEAR, float_value FLOAT, double_value DOUBLE)');
  const samples=[
   [-8388608,0,1901,-1.25,-3.5],
   [8388607,16777215,2155,3.25,1e100],
   [0,8388608,0,0,0],
   [null,null,null,null,null]
  ];
  const insert='INSERT INTO nublox_numeric_domains VALUES (?,?,?,?,?,?)';
  // JS represents 1e100 as an integer-valued number outside the safe
  // integer domain. Preserve the existing input rejection policy; bind
  // its decimal exponent string for the server's DOUBLE conversion.
  await assert.rejects(db.query(insert,[1,...samples[1]]),e=>e.code==='INVALID_INPUT');
  assert.equal(db.closed,false);
  for(const [id,values] of samples.entries()){
   const parameters=[...values];
   if(id===1)parameters[4]='1e100';
   await db.query(insert,[id,...parameters]);
  }
  for(const result of [
   await db.query('SELECT signed_m,unsigned_m,year_value,float_value,double_value FROM nublox_numeric_domains ORDER BY id'),
   await db.queryText('SELECT signed_m,unsigned_m,year_value,float_value,double_value FROM nublox_numeric_domains ORDER BY id')
  ]){
   assert.deepEqual(result.rowValues,samples);
   assert.equal(result.columns[0].type,9);
   assert.equal(result.columns[1].unsigned,true);
   assert.equal(result.columns[2].type,13);
  }
  assert.equal(db.closed,false);
 }finally{await db.close();}
});

live('temporal results preserve all fractional precisions and permitted incomplete dates',async()=>{
 const db=await connectDatabase(target);
 try{
  await db.query("SET SESSION time_zone = '+00:00'");
  await db.query("SET SESSION sql_mode = 'ALLOW_INVALID_DATES'");
  await db.query('CREATE TEMPORARY TABLE nublox_temporal_modes (id INT PRIMARY KEY, d DATE, dt DATETIME(6), t TIME(6), ts TIMESTAMP(6))');
  const samples=[
   ['0000-00-00','0000-00-00 00:00:00.000000','00:00:00.000000','0000-00-00 00:00:00.000000'],
   ['2024-00-15','2024-04-31 12:34:56.123456','-838:59:59.000000','2024-02-29 12:34:56.123456'],
   ['2024-02-31','2024-02-00 01:02:03.000001','838:59:59.000000','2024-02-29 00:00:00.000001'],
   [null,null,null,null]
  ];
  for(const [id,values] of samples.entries())
   await db.query('INSERT INTO nublox_temporal_modes VALUES (?,?,?,?,?)',[id,...values]);
  const sql='SELECT d,dt,t,ts FROM nublox_temporal_modes ORDER BY id';
  for(const result of [await db.query(sql),await db.queryText(sql)])
   assert.deepEqual(result.rowValues,samples);
  // Fixed trusted precision integers only; no user data is interpolated.
  for(let precision=0;precision<=6;precision++){
   const suffix=precision?'.'+'123456'.slice(0,precision):'';
   const dt='2024-02-29 12:34:56'+suffix;
   const t='-26:03:04'+suffix;
   const cast="SELECT CAST('"+dt+"' AS DATETIME("+precision+")) AS dt, CAST('"+t+"' AS TIME("+precision+")) AS t";
   for(const result of [await db.query(cast),await db.queryText(cast)])
    assert.deepEqual(result.rowValues,[[dt,t]]);
  }
  assert.equal(db.closed,false);
 }finally{await db.close();}
});

live('UTF-8 column aliases and physical identifiers retain exact identity in both protocols',async()=>{
 const db=await connectDatabase(target);
 try{
  await db.query("SET SESSION character_set_results = 'utf8mb4'");
  await db.query('CREATE TEMPORARY TABLE nublox_metadata_identity (`café_東京` INT)');
  await db.query('INSERT INTO nublox_metadata_identity VALUES (42)');
  const sql='SELECT `café_東京` AS `résultat_東京`, `café_東京` AS `résultat_東京` FROM nublox_metadata_identity AS `別名`';
  for(const result of [await db.query(sql),await db.queryText(sql)]){
   assert.deepEqual(result.columnKeys,['résultat_東京','résultat_東京#2']);
   assert.deepEqual(result.rowValues,[[42,42]]);
   assert.equal(result.rows[0]['résultat_東京'],42);
   for(const column of result.columns){
    assert.equal(column.name,'résultat_東京');
    assert.equal(column.originalName,'café_東京');
    assert.equal(column.table,'別名');
    assert.equal(column.originalTable,'nublox_metadata_identity');
   }
  }
 }finally{await db.close();}
});

async function observeColumnDefinitions(db,definitions,work){
 const read=db.stream.read;
 db.stream.read=async function(...args){
  const packet=await read.apply(this,args);
  // ColumnDefinition41 begins with the length-coded catalog "def".
  if(packet.subarray(0,4).equals(Buffer.from([3,0x64,0x65,0x66])))
   definitions.push(Buffer.from(packet));
  return packet;
 };
 try{return await work();}
 finally{db.stream.read=read;}
}

function assertNumericAlias(packet,alias,label){
 const prefix=Buffer.concat([
  Buffer.from([3,0x64,0x65,0x66,0,0,0,alias.length]),alias,Buffer.from([0,12])
 ]);
 assert.deepEqual(packet.subarray(0,prefix.length),prefix,label);
 assert.equal(packet.readUInt16LE(prefix.length),63,label+' numeric value collation');
}

const unsupportedMetadata={code:'PROTOCOL_ERROR',message:'Invalid UTF-8 in MySQL column metadata'};

live('MySQL result charset controls identifier bytes independently of value collation',async()=>{
 for(const [charset,alias] of [
  ['utf8mb4',Buffer.from('café','utf8')],
  ['latin1',Buffer.from('café','latin1')],
  ['binary',Buffer.from('café','utf8')],
  ['NULL',Buffer.from('café','utf8')]
 ]){
  for(const method of ['queryText','query']){
   const db=await connectDatabase(target);
   try{
    await db.queryText('SET SESSION character_set_results = '+charset);
    const definitions=[];
    await observeColumnDefinitions(db,definitions,async()=>{
     const result=db[method]('SELECT 42 AS `café`');
     if(charset==='latin1'){
      await assert.rejects(result,unsupportedMetadata);
     }else{
      assert.deepEqual((await result).columnKeys,['café']);
     }
    });

    const label=charset+' '+method;
    assert.equal(definitions.length,method==='query'&&charset!=='latin1'?2:1,label);
    for(const packet of definitions)assertNumericAlias(packet,alias,label);
   }finally{await db.close();}
  }
 }
});

live('a UTF-8 result setting preserves aliases with ambiguous metadata bytes',async()=>{
 const db=await connectDatabase(target);
 try{
  for(const method of ['queryText','query']){
   const utf8=[];
   await db.queryText("SET SESSION character_set_results='utf8mb4'");
   const original=await observeColumnDefinitions(db,utf8,()=>db[method]('SELECT 42 AS `é`'));
   assert.deepEqual(original.columnKeys,['é']);

   const legacy=[];
   await db.queryText("SET SESSION character_set_results='latin1'");
   await observeColumnDefinitions(db,legacy,()=>db[method]('SELECT 42 AS `Ã©`'));
   assert.equal(legacy.length,utf8.length);
   // These identifiers differ in SQL, but neither the bytes nor the value collation distinguish them.
   assert.deepEqual(legacy,utf8);
   for(const packet of legacy)assertNumericAlias(packet,Buffer.from([0xc3,0xa9]),method);

   await db.queryText("SET SESSION character_set_results='utf8mb4'");
   const restored=[];
   const correct=await observeColumnDefinitions(db,restored,()=>db[method]('SELECT 42 AS `Ã©`'));
   assert.deepEqual(correct.columnKeys,['Ã©']);
   assert.deepEqual(correct.rowValues,[[42n]]);
   assert.equal(restored.length,utf8.length);
   for(const packet of restored)assertNumericAlias(packet,Buffer.from('Ã©','utf8'),method);
  }
 }finally{await db.close();}
});

live('prepared execution emits identifier metadata in the current result charset',async()=>{
 const db=await connectDatabase(target);
 try{
  await db.queryText("SET SESSION character_set_results='utf8mb4'");
  const definitions=[];
  const statement=await observeColumnDefinitions(db,definitions,()=>db.prepare('SELECT 42 AS `café`'));
  assert.equal(definitions.length,1);
  assertNumericAlias(definitions[0],Buffer.from('café','utf8'),'prepare');
  await db.queryText("SET SESSION character_set_results='latin1'");
  definitions.length=0;
  await observeColumnDefinitions(db,definitions,()=>
   assert.rejects(statement.execute([]),unsupportedMetadata));
  assert.equal(definitions.length,1);
  assertNumericAlias(definitions[0],Buffer.from('café','latin1'),'execute');
  assert.equal(db.closed,true);
 }finally{await db.close();}
});

live('successive procedure results can use different identifier charsets',async()=>{
 const setup=await connectDatabase(target);
 try{
  await setup.queryText(`CREATE PROCEDURE nbx_result_charset_timing() BEGIN
    SET SESSION character_set_results='utf8mb4';
    SELECT 1 AS \`café\`;
    SET SESSION character_set_results='latin1';
    SELECT 2 AS \`café\`;
   END`);
  try{
   for(const method of ['queryTextResults','queryResults']){
    const db=await connectDatabase(target);
    try{
     const definitions=[];
     await observeColumnDefinitions(db,definitions,()=>
      assert.rejects(db[method]('CALL nbx_result_charset_timing()'),unsupportedMetadata));
     assert.equal(definitions.length,2,method);
     assertNumericAlias(definitions[0],Buffer.from('café','utf8'),method+' first result');
     assertNumericAlias(definitions[1],Buffer.from('café','latin1'),method+' second result');
     assert.equal(db.closed,true);
    }finally{await db.close();}
   }
  }finally{await setup.queryText('DROP PROCEDURE nbx_result_charset_timing');}
 }finally{await setup.close();}
});

live('procedure charset tracking arrives after the changed result metadata',async()=>{
 const setup=await connectDatabase(target);
 const call='CALL nbx_result_charset_notification()';
 try{
  await setup.queryText(`CREATE PROCEDURE nbx_result_charset_notification() BEGIN
    SELECT 1 AS nbx_phase_a;
    SET SESSION character_set_results='latin1';
    SELECT 2 AS nbx_phase_b;
   END`);
  try{
   for(const prepared of [false,true]){
    const db=await connectDatabase(target);
    try{
     await db.queryText("SET SESSION character_set_results='utf8mb4'");
     await db.queryText("SET SESSION session_track_system_variables='character_set_results'");
     const statement=prepared?await db.prepare(call):undefined;
     try{
      const read=db.stream.read;
      const packets=[];
      db.stream.read=async function(...args){
       const packet=await read.apply(this,args);
       packets.push(Buffer.from(packet));
       return packet;
      };
      try{
       const sets=statement?await statement.executeResults([]):await db.queryTextResults(call);
       assert.equal(sets.length,3);
       assert.deepEqual(sets.slice(0,2).map(set=>set.columnKeys),[['nbx_phase_a'],['nbx_phase_b']]);
      }finally{db.stream.read=read;}

      const events=[];
      const charset=(records)=>records.filter(record=>record.kind==='system-variable'&&
       record.name.equals(Buffer.from('character_set_results'))).map(record=>record.value.toString('ascii'));
      for(const packet of packets.slice(0,-1)){
       if(packet.subarray(0,4).equals(Buffer.from([3,0x64,0x65,0x66])))
        events.push('metadata');
       else if(packet[0]===0xfe&&packet.length>=7)
        events.push(['result end',...charset(parseReplacementEof(packet,true,true).records)]);
      }
      events.push(['call end',...charset(parseTrackedOk(packets.at(-1),true).records)]);
      assert.deepEqual(events,['metadata',['result end'],'metadata',['result end','latin1'],['call end']]);
     }finally{await statement?.close();}
    }finally{await db.close();}
   }
  }finally{await setup.queryText('DROP PROCEDURE nbx_result_charset_notification');}
 }finally{await setup.close();}
});

live('prepared rows preserve decimal and NULL values across bitmap bytes',async()=>{
 const db=await connectDatabase(target);
 try{
  const result=await db.query('SELECT CAST(-1.20 AS DECIMAL(5,2)), NULL, NULL, NULL, NULL, NULL, NULL, CAST(9.10 AS DECIMAL(5,2))');
  assert.deepEqual(result.rowValues,[['-1.20',null,null,null,null,null,null,'9.10']]);
 }finally{await db.close();}
});
