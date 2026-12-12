import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {fail} from '../dist/core/errors.js';
import {PacketStream} from '../dist/vendors/mysql/protocol/framing.js';
import {MysqlSession} from '../dist/vendors/mysql/adapter.js';
import {describeMysqlPreparedStatement} from '../dist/index.js';
import {F,T,sized,u16,u32} from '../dist/vendors/mysql/protocol/primitives.js';
import {MAX_PACKET_BYTES,MAX_RESULT_CELLS} from '../dist/core/resources.js';

class FixtureSocket extends EventEmitter{
  destroyed=false;
  destroy(){
    if(!this.destroyed){
      this.destroyed=true;
      this.emit('close');
    }
    return this;
  }
}

function fixture(header,negotiatedFlags=0,buffered=false,nativePrepare=false){
  const replies=Array.isArray(header)?[...header]:[header];
  const socket=new FixtureSocket();
  const stream=new PacketStream(socket);
  const session=new MysqlSession(stream,socket,{
    engine:'mysql',host:'127.0.0.1',port:3306,user:'fixture',
    password:'',security:'isolated-local',timeoutMs:2000
  },{
    version:'8.4-fixture',id:1,flags:0,
    seed:Buffer.alloc(20),plugin:'caching_sha2_password'
  },negotiatedFlags);
  const sent=[];
  let preparedClosed=false;
  if(!nativePrepare){
    session.prepareNative=async()=>({id:17,parameterCount:0});
    session.closeNative=async()=>{
      preparedClosed=true;
      sent.push(Buffer.from([0x19]));
    };
  }
  stream.send=async packet=>{
    sent.push(Buffer.from(packet));
    if(buffered){
      const frames=replies.splice(0).map((body,index)=>Buffer.concat([
        Buffer.from([body.length,0,0,index&255]),body
      ]));
      socket.emit('data',Buffer.concat(frames));
    }
  };
  if(!buffered)stream.read=async()=>{
    if(!replies.length)throw Error('Unexpected fixture packet read');
    return replies.shift();
  };
  return {socket,stream,session,sent,get preparedClosed(){return preparedClosed;},
    get remainingReplies(){return replies.length;}};
}

test('query rejects a malformed binary result header and revokes the native session',async()=>{
  for(const header of [Buffer.from([1,0x42]),Buffer.from([0xfb]),Buffer.from([0xfc,1])]){
    const f=fixture(header);
    await assert.rejects(f.session.query('SELECT 1'),
      error=>error.code==='PROTOCOL_ERROR');
    assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17],
      'never send COM_STMT_CLOSE into an untrusted result stream');
    assert.equal(f.preparedClosed,false);
    assert.equal(f.session.closed,true);
    assert.equal(f.socket.destroyed,true);
    await assert.rejects(f.session.query('SELECT 2'),
      error=>error.code==='CONNECTION_CLOSED');
  }
});

test('cursor never sends COM_STMT_CLOSE after a malformed binary result header',async()=>{
  for(const header of [Buffer.from([1,0x42]),Buffer.from([0xfb])]){
    const f=fixture(header);
    let invoked=false;
    await assert.rejects(f.session.withCursor('SELECT 1',[],async()=>{
      invoked=true;
    }),error=>error.code==='PROTOCOL_ERROR');
    assert.equal(invoked,false);
    assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17],
      'malformed header must revoke connection before cursor cleanup');
    assert.equal(f.preparedClosed,false);
    assert.equal(f.session.closed,true);
    assert.equal(f.socket.destroyed,true);
  }
});

const validColumn=Buffer.concat([
  ...['def','','','','value',''].map(value=>sized(Buffer.from(value))),
  Buffer.from([12]),u16(45),u32(1),Buffer.from([T.TINY]),
  u16(0),Buffer.from([0,0,0])
]);

test('malformed cursor column metadata and EOF fail closed before statement cleanup',async()=>{
  for(const packets of [
    [Buffer.from([1]),Buffer.from([0xfb])],
    [Buffer.from([1]),validColumn,Buffer.from([0xfe])]
  ]){
    const f=fixture(packets);
    let callbackCalled=false;
    await assert.rejects(f.session.withCursor('SELECT 1',[],async()=>{
      callbackCalled=true;
    }),error=>error.code==='PROTOCOL_ERROR');
    assert.equal(callbackCalled,false);
    assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17],
      'never send COM_STMT_CLOSE into an incomplete metadata response');
    assert.equal(f.preparedClosed,false);
    assert.equal(f.session.closed,true);
    assert.equal(f.socket.destroyed,true);
    await assert.rejects(f.session.query('SELECT 2'),
      error=>error.code==='CONNECTION_CLOSED');
  }
});

const metadataEof=Buffer.from([0xfe,0,0,2,0]);

const prepareWithParametersAndColumns=Buffer.concat([
  Buffer.from([0]),u32(17),u16(1),u16(2),Buffer.from([0]),u16(0)
]);

for(const [profile,flags] of [['legacy EOF',0],['deprecated EOF',F.DEPRECATE_EOF]]){
  const end=flags?[]:[metadataEof];
  const parameters=[validColumn,validColumn,...end];

  test(`prepare consumes both metadata groups with ${profile}`,async()=>{
    const f=fixture([prepareWithParametersAndColumns,...parameters,validColumn,...end],
      flags,false,true);
    const statement=await f.session.prepare('SELECT ? + ?');
    assert.equal(statement.parameterCount,2);
    assert.equal(f.remainingReplies,0);
    assert.deepEqual(f.sent.map(packet=>packet[0]),[0x16]);

    await statement.close();
    assert.deepEqual(f.sent[1],Buffer.concat([Buffer.from([0x19]),u32(17)]));
    assert.equal(f.socket.destroyed,false);
    f.stream.destroy();
  });

  test(`statement description drains both groups and releases the handle with ${profile}`,async()=>{
    const prepare=Buffer.from(prepareWithParametersAndColumns);
    prepare.writeUInt16LE(3,10);
    const f=fixture([prepare,...parameters,validColumn,...end],flags,false,true);
    const description=await describeMysqlPreparedStatement(f.session,'SELECT ? + ?');
    assert.equal(description.parameters.length,2);
    assert.equal(description.columns.length,1);
    assert.equal(description.columns[0].name,'value');
    assert.equal(description.warnings,3);
    assert.ok(Object.isFrozen(description)&&Object.isFrozen(description.columns)&&
      Object.isFrozen(description.parameters)&&Object.isFrozen(description.parameters[0]));
    assert.equal(f.remainingReplies,0);
    assert.deepEqual(f.sent.map(packet=>packet[0]),[0x16,0x19]);
    assert.deepEqual(f.sent[1],Buffer.concat([Buffer.from([0x19]),u32(17)]));
    assert.equal(f.socket.destroyed,false);
    f.stream.destroy();
  });

  test(`server ERR in either prepare metadata group retires the session with ${profile}`,async()=>{
    const err=Buffer.concat([Buffer.from([0xff]),u16(1105),Buffer.from('#HY000fixture')]);
    for(const prefix of [[validColumn],parameters]){
      const f=fixture([prepareWithParametersAndColumns,...prefix,err,validColumn],
        flags,false,true);
      await assert.rejects(f.session.prepare('SELECT ? + ?'),
        error=>error.code==='DATABASE_ERROR'&&error.sqlState==='HY000');
      assert.equal(f.remainingReplies,1);
      assert.equal(f.socket.destroyed,true);
      await assert.rejects(f.session.prepare('SELECT ?'),{code:'CONNECTION_CLOSED'});
      assert.deepEqual(f.sent.map(packet=>packet[0]),[0x16]);
    }
  });
}
const firstResultEof=Buffer.from([0xfe,0,0,8,0]);
const lastResultEof=Buffer.from([0xfe,0,0,2,0]);
test('invalid binary row encoding returns a redacted protocol error and retires the session',async()=>{
  const textColumn=Buffer.concat([
    ...['def','','','','value',''].map(value=>sized(Buffer.from(value))),
    Buffer.from([12]),u16(45),u32(8),Buffer.from([T.VAR_STRING]),
    u16(0),Buffer.from([0,0,0])
  ]);
  const f=fixture([Buffer.from([1]),textColumn,metadataEof,Buffer.from([0,0,1,0xff]),lastResultEof]);
  await assert.rejects(f.session.query('SELECT 1'),
    error=>error.code==='PROTOCOL_ERROR'&&error.message==='Malformed MySQL binary-protocol result row');
  assert.equal(f.session.closed,true);
  assert.equal(f.socket.destroyed,true);
  assert.equal(f.remainingReplies,1);
  assert.equal(f.preparedClosed,false);
  assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17]);
});

const binaryTinyRow=value=>Buffer.from([0,0,value]);
const resultPackets=(column,row,end)=>[
  Buffer.from([1]),column,metadataEof,binaryTinyRow(row),end
];

test('buffered text and binary rows retire the session on a late ERR',async()=>{
  const errorPacket=Buffer.from('ff2604233233303030','hex');
  for(const protocol of ['text','binary']){
    const row=protocol==='text'?sized(Buffer.from('7')):binaryTinyRow(7);
    const f=fixture([Buffer.from([1]),validColumn,metadataEof,
      ...Array(80).fill(row),errorPacket,lastResultEof],0,true);
    const result=protocol==='text'?f.session.queryText('SELECT 7'):f.session.query('SELECT 7');
    await assert.rejects(result,error=>error.code==='DATABASE_ERROR'&&error.vendorCode===1062);
    assert.equal(f.session.closed,true);
    assert.equal(f.preparedClosed,false);
    assert.deepEqual(f.sent.map(packet=>packet[0]),[protocol==='text'?3:0x17]);
    await assert.rejects(f.session.query('SELECT 2'),error=>error.code==='CONNECTION_CLOSED');
  }
});

test('a synchronous receive failure retires the session before statement cleanup',async()=>{
  for(const protocol of ['text','binary']){
    const row=protocol==='text'?sized(Buffer.from('7')):binaryTinyRow(7);
    const f=fixture([Buffer.from([1]),validColumn,metadataEof,
      ...Array(8).fill(row),lastResultEof],0,true);
    const read=f.stream.tryRead.bind(f.stream);
    let packets=0;
    f.stream.tryRead=()=>{
      if(++packets===6)throw fail('CONNECTION_CLOSED','Fixture receive failure');
      return read();
    };
    const result=protocol==='text'?f.session.queryText('SELECT 7'):f.session.query('SELECT 7');
    await assert.rejects(result,error=>error.code==='CONNECTION_CLOSED');
    assert.equal(f.socket.destroyed,true);
    assert.equal(f.preparedClosed,false);
    assert.deepEqual(f.sent.map(packet=>packet[0]),[protocol==='text'?3:0x17]);
  }
});

test('a fully queued result gives the event loop time to deliver cancellation',async()=>{
  for(const protocol of ['text','binary']){
    const row=protocol==='text'?sized(Buffer.from('7')):binaryTinyRow(7);
    const f=fixture([Buffer.from([1]),validColumn,metadataEof,
      ...Array(512).fill(row),lastResultEof],0,true);
    const controller=new AbortController();
    const read=f.stream.tryRead.bind(f.stream);
    let packets=0;
    f.stream.tryRead=()=>{
      if(++packets===100){
        setImmediate(()=>controller.abort());
        // Consume the checkpoint time slice without servicing the callback.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,12);
      }
      return read();
    };
    const options={signal:controller.signal};
    const result=protocol==='text'?f.session.queryText('SELECT 7',options):
      f.session.query('SELECT 7',[],options);
    await assert.rejects(result,error=>error.code==='CANCELLED');
    assert.equal(f.session.closed,true);
    assert.equal(f.preparedClosed,false);
    assert.ok(packets<=132,protocol+' consumed '+packets+' packets');
  }
});

test('cursor fallback revokes session before ordinary rows arrive or statement cleanup starts',async()=>{
  // The server has completed metadata but declined the requested cursor.
  // Exercise both an empty receive queue (delayed rows) and already queued
  // ordinary rows. A queue snapshot cannot prove an execution boundary.
  for(const tail of [[],[binaryTinyRow(42),lastResultEof]]){
    const f=fixture([Buffer.from([1]),validColumn,metadataEof,...tail]);
    let invoked=false;
    await assert.rejects(f.session.withCursor('SELECT 1',[],async()=>{
      invoked=true;
    }),error=>error.code==='UNSUPPORTED_FEATURE');
    assert.equal(invoked,false);
    assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17]);
    assert.equal(f.preparedClosed,false);
    assert.equal(f.remainingReplies,tail.length,'never attempt to materialize the fallback');
    assert.equal(f.session.closed,true);
    assert.equal(f.socket.destroyed,true);
    await assert.rejects(f.session.query('SELECT 2'),error=>error.code==='CONNECTION_CLOSED');
    assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17],'no retry or subsequent command');
  }
});

test('cursor malformed or continuing OK responses never permit native statement cleanup',async()=>{
  for(const packet of [Buffer.from([0]),Buffer.from([0,0,0,8,0,0,0]),Buffer.from([0,0,0,0,0x10,0,0])]){
    const f=fixture(packet);
    let invoked=false;
    await assert.rejects(f.session.withCursor('CALL fixture()',[],async()=>{
      invoked=true;
    }),error=>error.code==='PROTOCOL_ERROR'||error.code==='UNSUPPORTED_FEATURE');
    assert.equal(invoked,false);
    assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17]);
    assert.equal(f.preparedClosed,false);
    assert.equal(f.session.closed,true);
    assert.equal(f.socket.destroyed,true);
  }
});

test('cursor complete single OK response allows cleanup without invoking callback',async()=>{
  const f=fixture(Buffer.from([0,0,0,2,0,0,0]));
  let invoked=false;
  await assert.rejects(f.session.withCursor('DO 1',[],async()=>{
    invoked=true;
  }),error=>error.code==='UNSUPPORTED_FEATURE');
  assert.equal(invoked,false);
  assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17,0x19]);
  assert.equal(f.preparedClosed,true);
});

test('normal cursor still fetches and closes at a confirmed boundary',async()=>{
  const opened=Buffer.from([0xfe,0,0,0x42,0]);
  const exhausted=Buffer.from([0xfe,0,0,0x82,0]);
  const f=fixture([Buffer.from([1]),validColumn,opened,binaryTinyRow(42),exhausted]);
  try{
    const value=await f.session.withCursor('SELECT 42',[],async cursor=>{
      const rows=[];
      for await(const row of cursor)rows.push(row.values[0]);
      return rows;
    },{fetchSize:1});
    assert.deepEqual(value,[42]);
    assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17,0x1c,0x19]);
    assert.equal(f.preparedClosed,true);
    assert.equal(f.session.closed,false);
  }finally{await f.session.close();}
});

test('multiple valid prepared binary result sets retain row data and close safely',async()=>{
  const f=fixture([
    ...resultPackets(validColumn,42,firstResultEof),
    ...resultPackets(validColumn,43,lastResultEof)
  ]);
  try{
    const results=await f.session.queryResults('CALL two_results()');
    assert.equal(results.length,2);
    assert.equal(results[0].rows[0].value,42);
    assert.equal(results[1].rows[0].value,43);
    assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17,0x19],
      'successful execution must close its native prepared statement');
    assert.equal(f.preparedClosed,true);
    assert.equal(f.session.closed,false);
  }finally{await f.session.close();}
});

test('multi-result metadata is limited across the entire server response',async()=>{
  // Each column definition is individually valid, and each result set is
  // below the per-set metadata limit. The combined response is not.
  const largeOriginalTable=Buffer.alloc(Math.ceil(MAX_PACKET_BYTES/2),0x78);
  const wideColumn=Buffer.concat([
    sized(Buffer.from('def')),sized(Buffer.alloc(0)),sized(Buffer.alloc(0)),
    sized(largeOriginalTable),sized(Buffer.from('value')),sized(Buffer.alloc(0)),
    Buffer.from([12]),u16(45),u32(1),Buffer.from([T.TINY]),
    u16(0),Buffer.from([0,0,0])
  ]);
  assert.ok(wideColumn.length<MAX_PACKET_BYTES);
  assert.ok(wideColumn.length*2>MAX_PACKET_BYTES);
  const f=fixture([
    ...resultPackets(wideColumn,42,firstResultEof),
    ...resultPackets(wideColumn,43,lastResultEof)
  ]);
  await assert.rejects(f.session.queryResults('CALL two_wide_results()'),
    error=>error.code==='RESOURCE_LIMIT'&&
      /Combined MySQL result response exceeds byte limit/.test(error.message));
  assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17],
    'no COM_STMT_CLOSE may be sent into an unfinished multi-result response');
  assert.equal(f.preparedClosed,false);
  assert.equal(f.session.closed,true);
  assert.equal(f.socket.destroyed,true);
  await assert.rejects(f.session.query('SELECT 1'),
    error=>error.code==='CONNECTION_CLOSED');
});

test('compact all-NULL rows cannot exceed the buffered result-cell limit',async()=>{
  // A 1,000-column NULL row consumes only a 127-byte wire bitmap, but
  // materializes 1,000 array elements and 1,000 row-object properties.
  // The 1,001st row crosses the 1,000,000-cell execution-wide ceiling.
  const columnCount=1000;
  assert.equal(MAX_RESULT_CELLS,1_000_000);
  const cols=Array.from({length:columnCount},(_,i)=>Buffer.concat([
    sized(Buffer.from('def')),sized(Buffer.alloc(0)),sized(Buffer.alloc(0)),
    sized(Buffer.alloc(0)),sized(Buffer.from('field_'+i)),
    sized(Buffer.alloc(0)),
    Buffer.from([12]),u16(63),u32(1),Buffer.from([T.TINY]),
    u16(0),Buffer.from([0,0,0])
  ]));
  const bitmap=Buffer.alloc(Math.ceil((columnCount+2)/8),0xff);
  bitmap[0]&=0xfc; // the two leading bitmap bits are reserved
  const row=Buffer.concat([Buffer.from([0]),bitmap]);
  const wireBytes=(1001*row.length)+cols.reduce((n,col)=>n+col.length,0);
  assert.ok(wireBytes<MAX_PACKET_BYTES,
    'the wire-byte limit must not be the reason this fixture fails');
  const f=fixture([
    Buffer.from([0xfc,columnCount&255,columnCount>>8]),
    ...cols,
    metadataEof,
    ...Array(1001).fill(row),
    lastResultEof
  ]);
  await assert.rejects(f.session.queryResults('SELECT many_nulls'),
    error=>error.code==='RESOURCE_LIMIT'&&
      /materialized cell limit/.test(error.message));
  assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17],
    'do not send COM_STMT_CLOSE into an unfinished server response');
  assert.equal(f.preparedClosed,false);
  assert.equal(f.session.closed,true);
  assert.equal(f.socket.destroyed,true);
  await assert.rejects(f.session.query('SELECT 1'),
    error=>error.code==='CONNECTION_CLOSED');
});

test('decoded text can exhaust heap estimate before the valid wire response limit',async()=>{
  // ASCII remains small on the wire but is budgeted conservatively as
  // two bytes per JavaScript string code unit, plus result-object storage.
  const length=MAX_PACKET_BYTES-80;
  const textColumn=Buffer.concat([
    ...['def','','','','text_value',''].map(value=>sized(Buffer.from(value))),
    Buffer.from([12]),u16(45),u32(MAX_PACKET_BYTES),
    Buffer.from([T.VAR_STRING]),u16(0),Buffer.from([0,0,0])
  ]);
  const largeRow=Buffer.concat([
    Buffer.from([0,0]),sized(Buffer.alloc(length,0x61))
  ]);
  const totalWireBytes=1+textColumn.length+metadataEof.length+
    largeRow.length+lastResultEof.length;
  assert.ok(totalWireBytes<MAX_PACKET_BYTES,
    'the response must be legal under the independent wire budget');
  const f=fixture([Buffer.from([1]),textColumn,metadataEof,largeRow,lastResultEof]);
  await assert.rejects(f.session.query('SELECT giant_text'),
    error=>error.code==='RESOURCE_LIMIT'&&
      /materialized result exceeds memory budget/.test(error.message));
  assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17],
    'reject oversized decoded result without COM_STMT_CLOSE');
  assert.equal(f.preparedClosed,false);
  assert.equal(f.session.closed,true);
  assert.equal(f.socket.destroyed,true);
  await assert.rejects(f.session.query('SELECT 1'),
    error=>error.code==='CONNECTION_CLOSED');
});

test('cursor decoded memory budget revokes the socket even when callback catches fetch error',async()=>{
  const opened=Buffer.from([0xfe,0,0,0x42,0]);
  const exhausted=Buffer.from([0xfe,0,0,0x82,0]);
  // Legal packet size but estimated decoded storage >64 MiB.
  const length=MAX_PACKET_BYTES-80;
  const column=Buffer.concat([
    ...['def','','','','text_value',''].map(value=>sized(Buffer.from(value))),
    Buffer.from([12]),u16(45),u32(MAX_PACKET_BYTES),Buffer.from([T.VAR_STRING]),
    u16(0),Buffer.from([0,0,0])
  ]);
  const row=Buffer.concat([Buffer.from([0,0]),sized(Buffer.alloc(length,0x61))]);
  assert.ok(row.length<MAX_PACKET_BYTES);
  const f=fixture([Buffer.from([1]),column,opened,row,exhausted]);
  await assert.rejects(f.session.withCursor('SELECT giant_text',[],async cursor=>{
    try{await cursor.next();}
    catch(error){assert.equal(error.code,'RESOURCE_LIMIT');}
    return 'must not succeed';
  },{fetchSize:1}),e=>e.code==='RESOURCE_LIMIT'&&/materialized result exceeds memory budget/.test(e.message));
  assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17,0x1c]);
  assert.equal(f.preparedClosed,false);
  assert.equal(f.session.closed,true);
  assert.equal(f.socket.destroyed,true);
  assert.equal(f.remainingReplies,1);
});

test('wide NULL cursor batches enforce cell bounds before accepting the next row',async()=>{
  const count=4096;
  const columns=Array.from({length:count},(_,i)=>Buffer.concat([
    ...['def','','','','field_'+i,''].map(value=>sized(Buffer.from(value))),
    Buffer.from([12]),u16(63),u32(1),Buffer.from([T.TINY]),u16(0),Buffer.from([0,0,0])
  ]));
  const bitmap=Buffer.alloc(Math.ceil((count+2)/8),0xff);
  bitmap[0]&=0xfc;
  const row=Buffer.concat([Buffer.from([0]),bitmap]);
  const opened=Buffer.from([0xfe,0,0,0x42,0]);
  const exhausted=Buffer.from([0xfe,0,0,0x82,0]);
  const rows=Math.floor(MAX_RESULT_CELLS/count)+1;
  assert.ok(rows<=256&&row.length*rows<MAX_PACKET_BYTES);
  const f=fixture([Buffer.from([0xfc,0,16]),...columns,opened,...Array(rows).fill(row),exhausted]);
  await assert.rejects(f.session.withCursor('SELECT wide_nulls',[],async cursor=>cursor.next(),
    {fetchSize:256}),e=>e.code==='RESOURCE_LIMIT'&&/materialized cell limit/.test(e.message));
  assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17,0x1c]);
  assert.equal(f.session.closed,true);
  assert.equal(f.preparedClosed,false);
});

test('cursor memory accounting restarts for each independently bounded fetch batch',async()=>{
  // Each 12 MiB text row costs roughly 24 MiB estimated memory.
  // Three batches together exceed 64 MiB, but no individual batch does.
  const size=12*1024*1024;
  const column=Buffer.concat([
    ...['def','','','','text_value',''].map(value=>sized(Buffer.from(value))),
    Buffer.from([12]),u16(45),u32(size),Buffer.from([T.VAR_STRING]),
    u16(0),Buffer.from([0,0,0])
  ]);
  const row=Buffer.concat([Buffer.from([0,0]),sized(Buffer.alloc(size,0x61))]);
  const opened=Buffer.from([0xfe,0,0,0x42,0]);
  const exhausted=Buffer.from([0xfe,0,0,0x82,0]);
  const f=fixture([Buffer.from([1]),column,opened,row,opened,row,opened,row,exhausted]);
  try{
    const count=await f.session.withCursor('SELECT large_text',[],async cursor=>{
      let count=0;
      for await(const item of cursor){assert.equal(item.values[0].length,size);count++;}
      return count;
    },{fetchSize:1});
    assert.equal(count,3);
    assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17,0x1c,0x1c,0x1c,0x19]);
    assert.equal(f.session.closed,false);
  }finally{await f.session.close();}
});

const cursorStatusPacket=status=>Buffer.concat([Buffer.from([0xfe,0,0]),u16(status)]);
test('contradictory cursor opening flags revoke before callback or FETCH',async()=>{
  const f=fixture([Buffer.from([1]),validColumn,cursorStatusPacket(0xc2)]);
  await assert.rejects(f.session.withCursor('SELECT 42',[],async()=>{
    assert.fail('callback must not run');
  }),e=>e.code==='PROTOCOL_ERROR');
  assert.deepEqual(f.sent.map(p=>p[0]),[0x17]);
  assert.equal(f.preparedClosed,false);
  assert.equal(f.session.closed,true);
  assert.equal(f.socket.destroyed,true);
});
test('invalid cursor FETCH EOF states revoke even when callback catches the error',async()=>{
  const opened=cursorStatusPacket(0x42);
  const exhausted=cursorStatusPacket(0x82);
  const cases=[
    [[],opened,'PROTOCOL_ERROR'], // no progress, still open
    [[binaryTinyRow(42)],cursorStatusPacket(2),'PROTOCOL_ERROR'],
    [[binaryTinyRow(42)],cursorStatusPacket(0xc2),'PROTOCOL_ERROR'],
    [[],cursorStatusPacket(0xc2),'PROTOCOL_ERROR'],
    [[binaryTinyRow(42)],cursorStatusPacket(0x8a),'UNSUPPORTED_FEATURE'],
    [[binaryTinyRow(42)],cursorStatusPacket(0x1082),'UNSUPPORTED_FEATURE'],
    [[binaryTinyRow(42)],Buffer.from([0xfe]),'PROTOCOL_ERROR'],
    [[],Buffer.from([0xfe,0,0,0x82]),'PROTOCOL_ERROR'],
    [[],Buffer.from([0xfe,0,0,0x82,0,0]),'PROTOCOL_ERROR']
  ];
  for(const [rows,end,code] of cases){
    const f=fixture([Buffer.from([1]),validColumn,opened,...rows,end,exhausted]);
    await assert.rejects(f.session.withCursor('SELECT 42',[],async cursor=>{
      await assert.rejects(cursor.next(),e=>e.code===code);
      return 'must not report success';
    }),e=>e.code===code);
    assert.deepEqual(f.sent.map(p=>p[0]),[0x17,0x1c]);
    assert.equal(f.remainingReplies,1);
    assert.equal(f.preparedClosed,false);
    assert.equal(f.session.closed,true);
    assert.equal(f.socket.destroyed,true);
    await assert.rejects(f.session.query('SELECT 2'),e=>e.code==='CONNECTION_CLOSED');
  }
});
test('malformed first FETCH ERR cannot be treated as a recoverable SQL error',async()=>{
  const opened=cursorStatusPacket(0x42);
  for(const invalid of [Buffer.from([0xff]),Buffer.from([0xff,1,0,0x23,0x48,0x59,0x30,0x30,0xff])]){
    const f=fixture([Buffer.from([1]),validColumn,opened,invalid]);
    await assert.rejects(f.session.withCursor('SELECT 42',[],async cursor=>{
      await assert.rejects(cursor.next(),e=>e.code==='PROTOCOL_ERROR');
      return 'must not report success';
    }),e=>e.code==='PROTOCOL_ERROR');
    assert.deepEqual(f.sent.map(p=>p[0]),[0x17,0x1c]);
    assert.equal(f.preparedClosed,false);
    assert.equal(f.session.closed,true);
  }
});
test('complete first FETCH ERR preserves SQL diagnostics and safe cleanup',async()=>{
  const opened=cursorStatusPacket(0x42);
  const err=Buffer.concat([Buffer.from([0xff]),u16(1325),Buffer.from('#24000fixture SQL error')]);
  const f=fixture([Buffer.from([1]),validColumn,opened,err]);
  try{
    await assert.rejects(f.session.withCursor('SELECT 42',[],async cursor=>cursor.next()),
      e=>e.code==='DATABASE_ERROR'&&e.vendorCode===1325&&e.sqlState==='24000');
    assert.deepEqual(f.sent.map(p=>p[0]),[0x17,0x1c,0x19]);
    assert.equal(f.preparedClosed,true);
    assert.equal(f.session.closed,false);
  }finally{await f.session.close();}
});
test('empty exhausted FETCH is valid both initially and after an exact full batch',async()=>{
  const opened=cursorStatusPacket(0x42);
  const exhausted=cursorStatusPacket(0x82);
  for(const [packets,expected,commands] of [
    [[exhausted],[],[0x17,0x1c,0x19]],
    [[binaryTinyRow(42),opened,exhausted],[42],[0x17,0x1c,0x1c,0x19]]
  ]){
    const f=fixture([Buffer.from([1]),validColumn,opened,...packets]);
    try{
      const values=await f.session.withCursor('SELECT 42',[],async cursor=>{
        const rows=[];
        for await(const item of cursor)rows.push(item.values[0]);
        return rows;
      },{fetchSize:1});
      assert.deepEqual(values,expected);
      assert.deepEqual(f.sent.map(p=>p[0]),commands);
      assert.equal(f.remainingReplies,0);
      assert.equal(f.session.closed,false);
    }finally{await f.session.close();}
  }
});

test('invalid metadata identity revokes prepared query and cursor before row or cleanup commands',async()=>{
 const invalidColumn=Buffer.concat([
  ...['def','','','','value',''].map((value,i)=>sized(i===4?Buffer.from([0xff]):Buffer.from(value))),
  Buffer.from([12]),u16(45),u32(1),Buffer.from([T.TINY]),u16(0),Buffer.from([0,0,0])
 ]);
 for(const mode of ['query','cursor']){
  const f=fixture([Buffer.from([1]),invalidColumn,metadataEof,binaryTinyRow(42),lastResultEof]);
  const work=mode==='query'?f.session.query('SELECT 42'):
   f.session.withCursor('SELECT 42',[],async()=>assert.fail('invalid metadata must not reach callback'));
  await assert.rejects(work,e=>e.code==='PROTOCOL_ERROR');
  assert.deepEqual(f.sent.map(packet=>packet[0]),[0x17]);
  assert.equal(f.preparedClosed,false);
  assert.equal(f.session.closed,true);
  assert.equal(f.socket.destroyed,true);
  assert.equal(f.remainingReplies,3);
 }
});

test('negotiated command OK validates tracked state before query, probe or reset can succeed',async()=>{
 const malformed=Buffer.from([0,0,0,2,0x40,0,0,0]); // state-changed, empty info, missing state block
 // Last byte is info length; no length-encoded state field follows.
 const methods=[
  [0x17,f=>f.session.query('SET @x=1')],
  [0x03,f=>f.session.queryText('SET @x=1')],
  [0x0e,f=>f.session.healthCheckForPool(1000)],
  [0x1f,f=>f.session.resetForPool()]
 ];
 for(const [command,work] of methods){
  const f=fixture([malformed],F.SESSION_TRACK);
  await assert.rejects(work(f),e=>e.code==='PROTOCOL_ERROR');
  assert.deepEqual(f.sent.map(p=>p[0]),[command]);
  assert.equal(f.session.closed,true);
  assert.equal(f.socket.destroyed,true);
 }
});

const replacementEnd=status=>Buffer.concat([Buffer.from([0xfe,0,0]),u16(status),u16(0)]);
const replacementFlags=F.SESSION_TRACK|F.DEPRECATE_EOF;
test('replacement EOF materialized rows have no intermediate metadata terminator',async()=>{
 for(const [command,work,row] of [
  [0x17,f=>f.session.query('SELECT 42'),binaryTinyRow(42)],
  [0x03,f=>f.session.queryText('SELECT 42'),sized(Buffer.from('42'))]
 ]){
  const f=fixture([Buffer.from([1]),validColumn,row,replacementEnd(2)],replacementFlags);
  const result=await work(f);
  assert.deepEqual(result.rowValues,[[42]]);
  assert.equal(result.status,2);
  assert.equal(f.remainingReplies,0);
  assert.equal(f.session.closed,false);
  assert.deepEqual(f.sent.map(p=>p[0]),command===0x17?[0x17,0x19]:[0x03]);
  await f.session.close();
 }
});
test('replacement EOF OUT marker on final row terminator preserves trailing CALL acknowledgement',async()=>{
 const f=fixture([Buffer.from([1]),validColumn,binaryTinyRow(42),replacementEnd(0x1002),
  Buffer.from([0,0,0,2,0,0,0])],replacementFlags);
 const results=await f.session.queryResults('CALL fixture()');
 assert.equal(results.length,2);
 assert.equal(results[0].outParameters,true);
 assert.deepEqual(results[0].rowValues,[[42]]);
 assert.equal(f.remainingReplies,0);
 assert.equal(f.session.closed,false);
 assert.deepEqual(f.sent.map(p=>p[0]),[0x17,0x19]);
 await f.session.close();
});
test('replacement cursor opening and FETCH use OK terminators; fallback and malformed opening fail closed',async()=>{
 const f=fixture([Buffer.from([1]),validColumn,replacementEnd(0x42),
  binaryTinyRow(42),replacementEnd(0x82)],replacementFlags);
 const rows=await f.session.withCursor('SELECT 42',[],async cursor=>{
  const rows=[];for await(const {values} of cursor)rows.push(values);return rows;
 },{fetchSize:2});
 assert.deepEqual(rows,[[42]]);
 assert.equal(f.remainingReplies,0);
 assert.deepEqual(f.sent.map(p=>p[0]),[0x17,0x1c,0x19]);
 assert.equal(f.session.closed,false);
 await f.session.close();
 for(const [opening,code] of [[binaryTinyRow(42),'UNSUPPORTED_FEATURE'],
  [replacementEnd(0xc2),'PROTOCOL_ERROR'],[lastResultEof,'PROTOCOL_ERROR']]){
  const failed=fixture([Buffer.from([1]),validColumn,opening,replacementEnd(2)],replacementFlags);
  await assert.rejects(failed.session.withCursor('SELECT 42',[],async()=>assert.fail('callback must not run')),e=>e.code===code);
  assert.equal(failed.socket.destroyed,true);
  assert.equal(failed.remainingReplies,1);
  assert.deepEqual(failed.sent.map(p=>p[0]),[0x17]);
 }
});
test('malformed replacement terminator revokes before prepared cleanup',async()=>{
 const bad=Buffer.from([0xfe,0,0,2,0x40,0,0,0]);
 const f=fixture([Buffer.from([1]),validColumn,binaryTinyRow(42),bad],replacementFlags);
 await assert.rejects(f.session.query('SELECT 42'),e=>e.code==='PROTOCOL_ERROR');
 assert.equal(f.session.closed,true);
 assert.deepEqual(f.sent.map(p=>p[0]),[0x17]);
});

test('positive tracked row terminators preserve all flags and warnings in both native query paths',async()=>{
 const tracked=Buffer.from('fe0000024007000003020131','hex');
 for(const [work,row,commands] of [
  [f=>f.session.query('SELECT 42'),binaryTinyRow(42),[0x17,0x19]],
  [f=>f.session.queryText('SELECT 42'),sized(Buffer.from('42')),[0x03]]
 ]){
  const f=fixture([Buffer.from([1]),validColumn,row,tracked],replacementFlags);
  try{
   const result=await work(f);
   assert.deepEqual(result.rowValues,[[42]]);
   assert.equal(result.status,0x4002);
   assert.equal(result.warnings,7);
   assert.equal(f.remainingReplies,0);
   assert.equal(f.session.closed,false);
   assert.deepEqual(f.sent.map(p=>p[0]),commands);
  }finally{await f.session.close();}
 }
});
