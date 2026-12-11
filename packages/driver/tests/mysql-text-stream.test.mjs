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
