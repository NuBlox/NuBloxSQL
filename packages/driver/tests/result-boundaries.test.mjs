import {test} from 'node:test';
import assert from 'node:assert/strict';
import {T,sized,u16,u32} from '../dist/vendors/mysql/protocol/primitives.js';
import {binaryValues,binaryRow,columnKeys,objectRow} from '../dist/vendors/mysql/types.js';
import {eofStatus,assertSingleResult,acknowledgedOk,prepareOk,ok,field,errorPacket} from '../dist/vendors/mysql/protocol/results.js';
import {serverPacket} from '../dist/vendors/mysql/errors.js';
import {MysqlTextMetadataCache,readMetadata,readMetadataWithStatus} from '../dist/vendors/mysql/metadata.js';
import {MAX_PACKET_BYTES} from '../dist/core/resources.js';

const column=name=>({name,type:T.LONGLONG,charset:63,unsigned:false,
 schema:'test',table:'t',length:20,flags:0,decimals:0});
const int=n=>{const b=Buffer.alloc(8);b.writeBigInt64LE(BigInt(n));return b;};
const wire=(...values)=>Buffer.concat([Buffer.from([0]),Buffer.alloc(Math.ceil((values.length+2)/8)),...values.map(int)]);
const definition=(name,originalName=name,table='alias',originalTable='real_table')=>Buffer.concat([
 sized(Buffer.from('def')),sized(Buffer.from('test')),
 sized(Buffer.from(table)),sized(Buffer.from(originalTable)),
 sized(Buffer.from(name)),sized(Buffer.from(originalName)),
 Buffer.from([12]),u16(63),u32(20),Buffer.from([T.LONGLONG]),
 u16(0),Buffer.from([0,0,0])
]);

test('duplicate labels retain all positional values and cannot overwrite real names',()=>{
 const columns=['a','a','a#2','a','a#3','__proto__','__proto__'].map(column);
 const keys=columnKeys(columns);
 assert.deepEqual(keys,['a','a#4','a#2','a#5','a#3','__proto__','__proto__#2']);
 const values=binaryValues(wire(10,20,30,40,50,60,70),columns);
 assert.deepEqual(values,[10n,20n,30n,40n,50n,60n,70n]);
 const row=objectRow(values,keys);
 assert.deepEqual(keys.map(k=>row[k]),values);
 assert.equal(Object.getPrototypeOf(row),null);
 assert.equal(row['__proto__'],60n);
 assert.equal(row['__proto__#2'],70n);
 assert.deepEqual(binaryRow(wire(10,20,30,40,50,60,70),columns),row);
});

test('null bitmap and same-name columns remain aligned by position',()=>{
 const columns=[column('id'),column('id'),column('id')];
 const packet=Buffer.concat([Buffer.from([0,1<<3]),int(1),int(3)]);
 const values=binaryValues(packet,columns);
 assert.deepEqual(values,[1n,null,3n]);
 assert.deepEqual(columnKeys(columns),['id','id#2','id#3']);
 assert.deepEqual(Object.values(binaryRow(packet,columns)),values);
});

test('MySQL protocol 4.1 metadata keeps physical column origin, name and alias',()=>{
 const result=field(definition('display_name','actual_name','t','original_t'));
 assert.equal(result.name,'display_name');
 assert.equal(result.originalName,'actual_name');
 assert.equal(result.table,'t');
 assert.equal(result.originalTable,'original_t');
 assert.equal(result.schema,'test');
 assert.throws(()=>field(Buffer.concat([definition('x'),Buffer.from([0])])),/Trailing/);
});

test('text metadata reuse is byte-exact and isolated from callers and packet storage',()=>{
 const cache=new MysqlTextMetadataCache();
 const wire=definition('alias');
 const original=field(wire);
 const result=cache.read(wire,0);
 result.name='caller mutation';
 assert.deepEqual(cache.read(wire,0),original);
 wire[1]=0x78; // Change the catalog from def to xef.
 assert.throws(()=>cache.read(wire,0),/Invalid MySQL column metadata catalog/);
 assert.deepEqual(cache.read(definition('alias'),0),original);
 assert.equal(cache.read(definition('other'),0).name,'other');
 assert.deepEqual(cache.read(definition('alias'),0),original);
});

test('text metadata plan changes with aliases, duplicate keys and column count',()=>{
 const cache=new MysqlTextMetadataCache();
 const planFor=(...aliases)=>{
  cache.begin(aliases.length);
  const columns=aliases.map((name,index)=>cache.read(definition(name),index));
  return cache.resultPlan(columns);
 };
 const first=planFor('alias','alias');
 assert.deepEqual(first.keys,['alias','alias#2']);
 assert.strictEqual(planFor('alias','alias'),first);
 assert.deepEqual(planFor('alias','other').keys,['alias','other']);
 assert.deepEqual(planFor('alias').keys,['alias']);
 assert.deepEqual(planFor('alias','alias').keys,['alias','alias#2']);
});

test('ColumnDefinition41 rejects NULL markers in all six required metadata strings',async()=>{
 const names=['def','test','alias','physical','display','actual'];
 const fixed=Buffer.concat([
   Buffer.from([12]),u16(63),u32(20),Buffer.from([T.LONGLONG]),
   u16(0),Buffer.from([0,0,0])
 ]);
 const payload=(nullIndex=-1,empty=false)=>Buffer.concat([
   ...names.map((value,index)=>
     index===nullIndex?Buffer.from([0xfb]):
       sized(Buffer.from(empty&&index>0?'':value))
   ),
   fixed
 ]);
 for(let index=0;index<names.length;index++){
   const packet=payload(index);
   assert.throws(()=>field(packet),
     error=>error.code==='PROTOCOL_ERROR',
     'NULL marker rejected in field '+index);
   const get=async()=>packet;
   await assert.rejects(readMetadata(get,1),
     error=>error.code==='PROTOCOL_ERROR',
     'metadata reader must reject field '+index);
 }
 // An empty name/origin string uses length 0x00, not the NULL marker 0xfb.
 const empty=field(payload(-1,true));
 assert.equal(empty.name,'');
 assert.equal(empty.originalName,'');
 assert.equal(empty.schema,'');
 assert.equal(empty.table,'');
 assert.equal(empty.originalTable,'');
});

test('cumulative column metadata bytes are limited before a second oversized definition is decoded',async()=>{
 // One column definition remains below the logical-packet ceiling; two
 // such definitions exceed the aggregate metadata budget. Reuse the wire
 // buffer to keep the test itself from allocating multiple huge payloads.
 const packet=definition('x'.repeat(Math.ceil(MAX_PACKET_BYTES/2)),'original');
 assert.ok(packet.length<MAX_PACKET_BYTES);
 assert.ok(packet.length*2>MAX_PACKET_BYTES);
 let received=0;
 await assert.rejects(readMetadataWithStatus(async()=>{
   received++;
   return packet;
 },2),error=>error.code==='RESOURCE_LIMIT'&&
   /metadata exceeds byte limit/.test(error.message));
 assert.equal(received,2);
});

test('EOF flags and warnings are parsed strictly: no silent extra results',()=>{
 const eof=Buffer.from([0xfe,5,0,2,0]);
 assert.deepEqual(eofStatus(eof),{warnings:5,status:2});
 assert.doesNotThrow(()=>assertSingleResult(2));
 assert.throws(()=>assertSingleResult(8),e=>e.code==='UNSUPPORTED_FEATURE');
 assert.throws(()=>assertSingleResult(0x1000),e=>e.code==='UNSUPPORTED_FEATURE');
 for(const invalid of [Buffer.from([0xfe]),Buffer.from([0xfe,0,0,2]),
   Buffer.from([0,0,0,2,0]),Buffer.from([0xfe,0,0,2,0,0])])
   assert.throws(()=>eofStatus(invalid),/Malformed/);
 // The OK response may also signal additional result sets, even if the
 // initial command did not return a row-bearing result set.
 const multi=Buffer.from([0,0,0,8,0,0,0]);
 assert.throws(()=>ok(multi),e=>e.code==='UNSUPPORTED_FEATURE');
 assert.deepEqual(ok(Buffer.from([0,0,0,2,0,0,0])).rows,[]);
});

test('metadata consumer rejects truncated or multiple-result boundaries',async()=>{
 const get=(packets)=>async()=>{if(!packets.length)throw Error('Missing packet');return packets.shift();};
 const cols=await readMetadata(get([definition('value'),Buffer.from([0xfe,0,0,2,0])]),1);
 assert.equal(cols[0].name,'value');
 const bad=[definition('id'),Buffer.from([0xfe,0,0,8,0])];
 await assert.rejects(readMetadata(get(bad),1),e=>e.code==='UNSUPPORTED_FEATURE');
 await assert.rejects(readMetadata(get([definition('id'),Buffer.from([0xfe])]),1),/Malformed/);
});

test('seeded malformed-binary-row corpus always fails closed or returns exact column count',()=>{
 const cols=[column('one'),column('two'),column('three'),column('four')];
 let seed=0x12345678,valid=0,invalid=0;
 const next=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return seed>>>0;};
 for(let i=0;i<2500;i++){
   const length=next()%55,packet=Buffer.alloc(length);
   for(let j=0;j<length;j++)packet[j]=next()&255;
   try{
     const values=binaryValues(packet,cols);
     assert.equal(values.length,cols.length);
     valid++;
   }catch(error){
     assert.ok(error instanceof Error);
     invalid++;
   }
 }
 assert.ok(invalid>2000,'Most random malformed packets should fail');
 assert.equal(valid+invalid,2500);
});

test('critical command acknowledgements require complete Classic protocol 4.1 OK fields',()=>{
 const standard=Buffer.from([0,0,0,2,0,1,0]);
 const valid=acknowledgedOk(standard);
 assert.equal(valid.status,2);
 assert.equal(valid.warnings,1);
 assert.equal(valid.affectedRows,0);
 assert.equal(valid.insertId,0);
 assert.deepEqual(acknowledgedOk(Buffer.concat([
   standard,Buffer.from('optional info','ascii')
 ])).rows,[]);
 for(let end=0;end<standard.length;end++){
   assert.throws(()=>acknowledgedOk(standard.subarray(0,end)),
     error=>error.code==='PROTOCOL_ERROR','truncated length='+end);
 }
 const invalid=[
   Buffer.from([0,0xfb,0,2,0,0,0]), // NULL affected-rows count
   Buffer.from([0,0,0xfb,2,0,0,0]), // NULL insert ID
   Buffer.from([0,0xfc,1]), // truncated length-encoded count
   Buffer.from([0xff,0,0,2,0,0,0]) // not an OK header
 ];
 for(const packet of invalid)
   assert.throws(()=>acknowledgedOk(packet),
     error=>error.code==='PROTOCOL_ERROR');
 assert.throws(()=>acknowledgedOk(Buffer.from([0,0,0,8,0,0,0])),
   error=>error.code==='UNSUPPORTED_FEATURE');
});

test('prepared statement OK cannot claim SQL success without complete Protocol 4.1 fields',()=>{
 const standard=Buffer.from([0,1,0,2,0,0,0]);
 assert.equal(ok(standard).affectedRows,1);
 for(let end=0;end<standard.length;end++){
   for(const allowMultiple of [false,true])
     assert.throws(()=>ok(standard.subarray(0,end),allowMultiple),
       error=>error.code==='PROTOCOL_ERROR',
       'truncated prepared SQL OK length='+end);
 }
 const variants=[
   Buffer.from([0,0xfb,0,2,0,0,0]),
   Buffer.from([0,0,0xfb,2,0,0,0]),
   Buffer.from([0,0xfc,1]),
   Buffer.from([0xff,0,0,2,0,0,0])
 ];
 for(const packet of variants)
   assert.throws(()=>ok(packet,true),error=>error.code==='PROTOCOL_ERROR');
 const continuation=Buffer.from([0,1,0,8,0,0,0]);
 assert.throws(()=>ok(continuation),
   error=>error.code==='UNSUPPORTED_FEATURE');
 assert.equal(ok(continuation,true).status,8,
   'valid stored procedure OK may legitimately announce more result sets');
 assert.equal(ok(Buffer.concat([standard,Buffer.from('server info')])).affectedRows,1);
});

test('native COM_STMT_PREPARE_OK requires the negotiated twelve-byte reply',()=>{
  const packet=Buffer.from([0,0x40,0x30,0x20,0x10,2,0,3,0,0,7,0]);
  assert.deepEqual(prepareOk(packet),{
    id:0x10203040,columnCount:2,parameterCount:3,warnings:7
  });
  for(let n=0;n<12;n++)
    assert.throws(()=>prepareOk(packet.subarray(0,n)),
      e=>e.code==='PROTOCOL_ERROR','truncated prepare length='+n);
  for(const tail of [0,0xff])
    assert.throws(()=>prepareOk(Buffer.concat([packet,Buffer.from([tail])])),
      e=>e.code==='PROTOCOL_ERROR','extended reply must fail');
  const badReserved=Buffer.from(packet);
  badReserved[9]=0x01;
  assert.throws(()=>prepareOk(badReserved),e=>e.code==='PROTOCOL_ERROR');
  const badMarker=Buffer.from(packet);
  badMarker[0]=0xfe;
  assert.throws(()=>prepareOk(badMarker),e=>e.code==='PROTOCOL_ERROR');
});

test('Protocol 4.1 server errors require a complete marked five-byte SQLSTATE',()=>{
  const packet=(state='HY000',message='Access denied')=>Buffer.concat([
    Buffer.from([0xff,0x15,0x04,0x23]),
    Buffer.from(state,'ascii'),
    Buffer.from(message,'utf8')
  ]);
  assert.deepEqual(errorPacket(packet()),{
    code:1045,state:'HY000'
  });
  assert.deepEqual(errorPacket(packet('42000','')),{
    code:1045,state:'42000'
  });
  assert.throws(()=>serverPacket(packet()),error=>
    error.code==='DATABASE_ERROR'&&error.vendorCode===1045&&
    error.sqlState==='HY000'&&error.message==='MySQL rejected the command');
  const valid=packet();
  // ASCII decoding masks bit 7 in Node: a high-bit-corrupted SQLSTATE
  // must not be normalised into a valid-looking vendor error.
  const highBitStates=Array.from({length:5},(_,i)=>{
    const corrupted=Buffer.from(valid);
    corrupted[4+i]|=0x80;
    return corrupted;
  });
  const malformed=[
    ...highBitStates,
    ...Array.from({length:9},(_,n)=>valid.subarray(0,n)),
    Buffer.from([0,0x15,0x04,0x23,72,89,48,48,48]),
    Buffer.from([0xff,0x15,0x04,0x21,72,89,48,48,48]),
    Buffer.from([0xff,0x15,0x04,0x23,72,89,48,48]),
    packet('HY00?'),
    packet('hy000'),
    packet('H 000'),
    packet('H\\0Y00')
  ];
  for(const invalid of malformed){
    assert.throws(()=>errorPacket(invalid),
      error=>error.code==='PROTOCOL_ERROR',
      'Malformed error packets must not be treated as recoverable SQL errors');
  }
  for(const invalid of malformed.filter(buf=>buf[0]===0xff)){
    assert.throws(()=>serverPacket(invalid),
      error=>error.code==='PROTOCOL_ERROR');
  }
});

test('ColumnDefinition41 fixed-width fields preserve independent boundary values and reject every truncation',()=>{
 const fields=['def','database','alias','physical','display','actual'];
 const prefix=Buffer.concat(fields.map(name=>sized(Buffer.from(name))));
 const packet=Buffer.concat([prefix,Buffer.from([12]),u16(309),u32(0xffffffff),
  Buffer.from([T.NEWDECIMAL]),u16(0x8020),Buffer.from([30,0,0])]);
 assert.deepEqual(field(packet),{
  name:'display',schema:'database',table:'alias',originalName:'actual',
  originalTable:'physical',charset:309,length:0xffffffff,type:T.NEWDECIMAL,
  flags:0x8020,decimals:30,unsigned:true
 });
 for(let n=0;n<packet.length;n++)assert.throws(()=>field(packet.subarray(0,n)),
  undefined,'truncated metadata at byte '+n);
 for(const fixed of [0,11,13,251]){
  const malformed=Buffer.from(packet);
  malformed[prefix.length]=fixed;
  assert.throws(()=>field(malformed),/column metadata length/);
 }
});

test('metadata names preserve exact UTF-8 scalars, literal replacement character and leading U+FEFF',()=>{
 const result=field(definition('\ufeffcafé_東京_\ufffd','original_é','別名','物理表'));
 assert.equal(result.name,'\ufeffcafé_東京_\ufffd');
 assert.equal(result.originalName,'original_é');
 assert.equal(result.table,'別名');
 assert.equal(result.originalTable,'物理表');
 assert.equal(result.charset,63,'value collation does not determine metadata encoding');
});
test('metadata rejects invalid UTF-8 in each identifier without replacing bytes',()=>{
 const names=['def','schema','alias','physical','display','actual'];
 const fixed=Buffer.concat([Buffer.from([12]),u16(45),u32(1),Buffer.from([T.TINY]),u16(0),Buffer.from([0,0,0])]);
 for(let index=1;index<names.length;index++)
  for(const bad of [Buffer.from([0xff]),Buffer.from([0xc0,0xaf]),Buffer.from([0xed,0xa0,0x80]),Buffer.from([0xe2,0x82]),Buffer.from([0xe9])]){
   const packet=Buffer.concat([...names.map((name,i)=>sized(i===index?bad:Buffer.from(name))),fixed]);
   assert.throws(()=>field(packet),e=>e.code==='PROTOCOL_ERROR'&&/Invalid UTF-8/.test(e.message));
  }
});
test('native metadata catalog must be the exact documented byte string',()=>{
 const valid=definition('value');
 for(const catalog of [Buffer.alloc(0),Buffer.from('DEF'),Buffer.from('xyz'),Buffer.from([0xe4,0x65,0x66]),Buffer.from('def\0')]){
  const packet=Buffer.concat([sized(catalog),valid.subarray(4)]);
  assert.throws(()=>field(packet),e=>e.code==='PROTOCOL_ERROR'&&/catalog/.test(e.message));
 }
 assert.equal(field(valid).name,'value');
});
