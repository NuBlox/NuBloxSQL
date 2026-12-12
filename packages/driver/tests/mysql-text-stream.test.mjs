import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {EventEmitter} from 'node:events';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {test} from 'node:test';
import {connectDatabase,createDatabasePool,MysqlSession,streamMysqlText} from '../dist/index.js';
import {MAX_FRAME_PAYLOAD,PacketStream} from '../dist/vendors/mysql/protocol/framing.js';

const ack=(sequence,status)=>Buffer.from([7,0,0,sequence,0,0,0,status,0,0,0]);
const multiAck=Buffer.concat([ack(1,8),ack(2,2)]);
const sql='CALL read_only_fixture()';

class FixtureSocket extends EventEmitter {
  destroyed=false;
  paused=false;
  writes=0;

  constructor(response){
    super();
    this.response=response;
  }
  pause(){this.paused=true;return this;}
  resume(){this.paused=false;return this;}
  write(frame,callback){
    if(frame[4]===3){
      assert.equal(this.paused,false);
      this.writes++;
      queueMicrotask(()=>{if(!this.destroyed&&this.response)this.emit('data',this.response);});
    }
    callback?.();
    return true;
  }
  destroy(){
    if(!this.destroyed){
      this.destroyed=true;
      this.emit('close');
    }
    return this;
  }
}

function open(response=multiAck){
  const socket=new FixtureSocket(response);
  const session=new MysqlSession(new PacketStream(socket),socket,{
    engine:'mysql',host:'127.0.0.1',port:3306,user:'fixture',password:'',
    security:'isolated-local',timeoutMs:2500
  },{
    version:'8.4-fixture',plugin:'caching_sha2_password',seed:Buffer.alloc(20),id:1,flags:0
  });
  return {socket,session};
}

test('native text stream awaits each visitor and supports session reuse',async()=>{
  const {session,socket}=open();
  const events=[];
  try{
    const report=await streamMysqlText(session,sql,async event=>{
      events.push([event.kind,event.index,event.complete]);
      if(!event.complete){
        assert.equal(socket.paused,true);
        await nextTurn();
        assert.equal(events.length,1);
        await assert.rejects(session.queryText('SELECT 1'),{code:'INVALID_INPUT'});
      }
    });
    assert.deepEqual(report,{resultSets:2,rows:0});
    assert.deepEqual(events,[['ack',0,false],['ack',1,true]]);
    assert.equal(socket.paused,false);
    assert.equal((await session.queryTextResults(sql)).length,2);
    assert.equal(socket.writes,2);
  }finally{await session.close();}
});

test('active cancellation suppresses trailing events and queued SQL',async()=>{
  const {session,socket}=open();
  const controller=new AbortController();
  const seen=[];
  const active=streamMysqlText(session,sql,event=>{
    seen.push(event.complete);
    controller.abort();
  },{signal:controller.signal});
  const pending=session.queryText('SELECT 1');
  const results=await Promise.allSettled([active,pending]);
  await nextTurn();
  assert.deepEqual(results.map(result=>result.reason?.code),['CANCELLED','CONNECTION_CLOSED']);
  assert.deepEqual(seen,[false]);
  assert.equal(socket.destroyed,true);
  assert.equal(socket.writes,1);
});

test('cancellation after packet delivery suppresses the revoked visitor',async()=>{
  const {session,socket}=open(null);
  const controller=new AbortController();
  const seen=[];
  const operation=streamMysqlText(session,sql,event=>{seen.push(event);},
    {signal:controller.signal});
  const cancelled=assert.rejects(operation,{code:'CANCELLED'});
  await nextTurn();
  assert.equal(socket.writes,1);
  socket.emit('data',multiAck);
  controller.abort();
  await cancelled;
  await nextTurn();
  assert.deepEqual(seen,[]);
  assert.equal(socket.destroyed,true);
});

test('visitor rejection is returned unchanged and an incomplete result retires the socket',async()=>{
  for(const terminal of [false,true]){
    const {session,socket}=open();
    const failure=new Error('visitor rejected result');
    try{
      await assert.rejects(streamMysqlText(session,sql,event=>{
        if(event.complete===terminal)throw failure;
      }),error=>error===failure);
      assert.equal(socket.destroyed,!terminal);
      if(terminal)assert.equal((await session.queryTextResults(sql)).length,2);
    }finally{await session.close();}
  }
});

test('a terminal acknowledgement with unread protocol traffic retires the socket',async()=>{
  const {session,socket}=open(Buffer.concat([ack(1,2),ack(2,2)]));
  let seen=0;
  await assert.rejects(streamMysqlText(session,sql,()=>{seen++;}),{code:'PROTOCOL_ERROR'});
  assert.equal(seen,0);
  assert.equal(socket.destroyed,true);
});

test('demand framing pauses at an exact frame boundary and reassembles a fragmented logical packet',async()=>{
  const socket=new FixtureSocket();
  const stream=new PacketStream(socket);
  try{
    stream.beginDemandReads();
    const first=stream.read();
    socket.emit('data',Buffer.from([1,0,0,0,71]));
    assert.deepEqual(await first,Buffer.from([71]));
    assert.equal(socket.paused,true);

    const second=stream.read();
    assert.equal(socket.paused,false);
    const payload=Buffer.alloc(MAX_FRAME_PAYLOAD,0x61);
    socket.emit('data',Buffer.from([0xff,0xff,0xff,1]));
    for(let offset=0;offset<payload.length;offset+=65536)
      socket.emit('data',payload.subarray(offset,offset+65536));
    socket.emit('data',Buffer.from([1,0,0,2,0x62]));
    const logical=await second;
    assert.equal(socket.paused,true);
    assert.equal(logical.length,MAX_FRAME_PAYLOAD+1);
    assert.equal(logical.subarray(0,-1).equals(payload),true);
    assert.equal(logical.at(-1),0x62);
    stream.endDemandReads();
    assert.equal(socket.paused,false);
  }finally{stream.destroy();}
});

const live=process.env.NUBLOX_LIVE_MYSQL_TLS==='1'?test:test.skip;

function verifiedTarget(){
  return {
    engine:'mysql',host:'127.0.0.1',serverName:'localhost',
    port:Number(process.env.MYSQL_TLS_PORT||3307),
    user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
    database:'nublox_test',security:'verified-tls',
    ca:readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8'),timeoutMs:12000
  };
}

live('verified TLS text streaming exposes stored procedure boundaries and compares native rows',async()=>{
  const session=await connectDatabase(verifiedTarget());
  try{
    assert.ok(session.info.capabilities.includes('mysql.text-streaming'));
    assert.ok(Object.isFrozen(session.info.capabilities));
    const sql='CALL nublox_multi_result(41)';
    const expected=await session.queryTextResults(sql);
    const names=[],rows=[],ends=[];
    const report=await streamMysqlText(session,sql,async event=>{
      if(event.kind==='metadata')names.push(event.columnKeys);
      if(event.kind==='row'){await nextTurn();rows.push(event.values);}
      if(event.kind==='end'||event.kind==='ack')ends.push([event.kind,event.index,event.complete]);
    });
    assert.deepEqual(report,{resultSets:3,rows:2});
    assert.deepEqual(rows,expected.flatMap(set=>set.rowValues??[]));
    assert.deepEqual(names,expected.filter(set=>set.columns.length).map(set=>set.columnKeys));
    assert.deepEqual(ends,[['end',0,false],['end',1,false],['ack',2,true]]);
    assert.equal((await session.queryText('SELECT 19 AS answer')).rows[0].answer,19n);
  }finally{await session.close();}
});

live('verified TLS stream supports a physically fragmented binary row and a large row count',async()=>{
  const session=await connectDatabase(verifiedTarget());
  try{
    let observedBody=false;
    assert.deepEqual(await streamMysqlText(session,
      "SELECT CAST(REPEAT('x',16777240) AS BINARY) AS body",async event=>{
        if(event.kind!=='row')return;
        await nextTurn();
        const body=event.values[0];
        assert.ok(Buffer.isBuffer(body));
        assert.equal(body.byteLength,16777240);
        assert.deepEqual([body[0],body.at(-1)],[120,120]);
        observedBody=true;
      }),{resultSets:1,rows:1});
    assert.equal(observedBody,true);

    const digits='SELECT 0 AS n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 '+
      'UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 '+
      'UNION ALL SELECT 8 UNION ALL SELECT 9';
    const many='WITH digits AS ('+digits+') SELECT 42 AS payload FROM digits a '+
      'CROSS JOIN digits b CROSS JOIN digits c CROSS JOIN digits d CROSS JOIN digits e LIMIT 12001';
    let seen=0;
    assert.deepEqual(await streamMysqlText(session,many,event=>{
      if(event.kind==='row'){
        assert.equal(event.row.payload,42n);
        seen++;
      }
    }),{resultSets:1,rows:12001});
    assert.equal(seen,12001);
  }finally{await session.close();}
});

live('verified TLS pooled stream tracks early abort and discards only the interrupted session',async()=>{
  const pool=createDatabasePool(verifiedTarget(),{maxConnections:1});
  const connectionId=async lease=>(await lease.queryText('SELECT CONNECTION_ID() AS id')).rows[0].id;
  try{
    const first=await pool.withConnection(async lease=>{
      const id=await connectionId(lease);
      assert.ok(lease.info.capabilities.includes('mysql.text-streaming'));
      assert.ok(Object.isFrozen(lease.info.capabilities));
      await streamMysqlText(lease,'SELECT 18',()=>{});
      return id;
    });
    await pool.withConnection(async lease=>{
      assert.equal(await connectionId(lease),first);
      assert.ok(lease.info.capabilities.includes('mysql.text-streaming'));
      const controller=new AbortController();
      await assert.rejects(streamMysqlText(lease,'CALL nublox_multi_result(41)',event=>{
        if(event.kind==='metadata')controller.abort();
      },{signal:controller.signal}),{code:'CANCELLED'});
      assert.equal(lease.closed,true);
    });
    assert.notEqual(await pool.withConnection(connectionId),first);
  }finally{await pool.close();}
});

live('verified TLS transaction stream sees uncommitted writes and drains trailing results',async()=>{
  const session=await connectDatabase(verifiedTarget());
  try{
    await session.queryText('CREATE TEMPORARY TABLE nbx_tx_stream_values (value INT) ENGINE=InnoDB');
    let escaped;
    await session.transaction(async tx=>{
      escaped=tx;
      await tx.query('INSERT INTO nbx_tx_stream_values VALUES (?)',[37]);
      const values=[];
      let complete=false;
      const stream=streamMysqlText(tx,'SELECT value FROM nbx_tx_stream_values',async event=>{
        if(event.kind==='row'){
          values.push(event.row.value);
          await assert.rejects(tx.queryText('SELECT 1'),{code:'INVALID_INPUT'});
          await assert.rejects(session.queryText('SELECT 1'),{code:'INVALID_INPUT'});
        }
        if(event.kind==='end')complete=event.complete;
      });
      const queued=tx.queryText('SELECT 2 AS answer').then(result=>{
        assert.equal(complete,true);
        return result;
      });
      const [summary,queuedResult]=await Promise.allSettled([stream,queued]);
      if(summary.status==='rejected')throw summary.reason;
      if(queuedResult.status==='rejected')throw queuedResult.reason;
      assert.deepEqual(summary.value,{resultSets:1,rows:1});
      assert.deepEqual(values,[37]);
      assert.equal(queuedResult.value.rows[0].answer,2n);
      const events=[];
      assert.deepEqual(await streamMysqlText(tx,'CALL nublox_multi_result(41)',event=>{
        if(event.kind==='end'||event.kind==='ack')events.push([event.kind,event.complete]);
      }),{resultSets:3,rows:2});
      assert.deepEqual(events,[['end',false],['end',false],['ack',true]]);
      await assert.rejects(streamMysqlText(tx,'SELECT 1 FROM nbx_tx_stream_missing',()=>{}),
        {code:'DATABASE_ERROR',vendorCode:1146});
      await assert.rejects(streamMysqlText(tx,'SELECT 1',()=>{},{timeoutMs:100}),
        {code:'INVALID_INPUT'});
      assert.equal((await tx.queryText('SELECT COUNT(*) AS count FROM nbx_tx_stream_values')).rows[0].count,1n);
    });
    await assert.rejects(streamMysqlText(escaped,'SELECT 1',()=>{}),{code:'CONNECTION_CLOSED'});
    assert.equal((await session.queryText('SELECT value FROM nbx_tx_stream_values')).rows[0].value,37);
    const visitorError=new Error('Terminal visitor rejected');
    await assert.rejects(session.transaction(async tx=>{
      await tx.query('INSERT INTO nbx_tx_stream_values VALUES (?)',[42]);
      await streamMysqlText(tx,'SELECT 1',event=>{
        if(event.kind==='end')throw visitorError;
      });
    }),error=>error===visitorError);
    assert.equal((await session.queryText('SELECT COUNT(*) AS count FROM nbx_tx_stream_values')).rows[0].count,1n);
  }finally{await session.close();}
});

live('verified TLS transaction stream abort rolls back writes and retires a pooled connection',async()=>{
  const target=verifiedTarget();
  const session=await connectDatabase(target);
  const pool=createDatabasePool(target,{maxConnections:1});
  try{
    await session.queryText('CREATE TABLE nbx_tx_stream_abort (id INT PRIMARY KEY) ENGINE=InnoDB');
    let firstId;
    await pool.withConnection(async lease=>{
      firstId=(await lease.queryText('SELECT CONNECTION_ID() AS id')).rows[0].id;
      const controller=new AbortController();
      await assert.rejects(lease.transaction(async tx=>{
        await tx.query('INSERT INTO nbx_tx_stream_abort VALUES (?)',[1]);
        await streamMysqlText(tx,'CALL nublox_multi_result(41)',event=>{
          if(event.kind==='row')controller.abort();
        });
      },{signal:controller.signal}),{code:'CANCELLED'});
      assert.equal(lease.closed,true);
    });
    await pool.withConnection(async lease=>{
      const result=await lease.queryText('SELECT CONNECTION_ID() AS id, COUNT(*) AS count FROM nbx_tx_stream_abort');
      assert.notEqual(result.rows[0].id,firstId);
      assert.equal(result.rows[0].count,0n);
    });
  }finally{
    try{await session.queryText('DROP TABLE IF EXISTS nbx_tx_stream_abort');}
    finally{await pool.close();await session.close();}
  }
});

live('verified TLS transaction stream rejects an implicit commit before delivering its acknowledgement',async()=>{
  const target=verifiedTarget();
  const session=await connectDatabase(target);
  const observer=await connectDatabase(target);
  try{
    await session.queryText('CREATE TABLE nbx_tx_stream_commit (id INT PRIMARY KEY) ENGINE=InnoDB');
    const events=[];
    await assert.rejects(session.transaction(async tx=>{
      await tx.query('INSERT INTO nbx_tx_stream_commit VALUES (?)',[1]);
      await streamMysqlText(tx,'CREATE TABLE nbx_tx_stream_ddl (id INT)',event=>events.push(event));
    }),{code:'TRANSACTION_OUTCOME_UNKNOWN'});
    assert.deepEqual(events,[]);
    assert.equal(session.closed,true);
    assert.equal((await observer.queryText('SELECT COUNT(*) AS count FROM nbx_tx_stream_commit')).rows[0].count,1n);
  }finally{
    try{await observer.queryText('DROP TABLE IF EXISTS nbx_tx_stream_commit, nbx_tx_stream_ddl');}
    finally{await session.close();await observer.close();}
  }
});
