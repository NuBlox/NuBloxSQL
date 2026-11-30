import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectDatabase,listMysqlEvents} from '../dist/index.js';

test('event inventory binds scope and preserves schedules and legacy replica status',async()=>{
 const calls=[];
 const timestamp='2035-01-02 10:00:00';
 const first=['app','once','+05:30','ONE TIME',timestamp,null,null,null,null,'DISABLED','PRESERVE']
  .map(value=>typeof value==='string'?Buffer.from(value):value);
 const second=['app','repeat','SYSTEM','RECURRING',null,"'1:15'",'HOUR_MINUTE',timestamp,null,
  'SLAVESIDE_DISABLED','NOT PRESERVE'].map(value=>typeof value==='string'?Buffer.from(value):value);
 let rows=[first,second];
 const session={info:{engine:'mysql'},query:async(...args)=>{
  calls.push(args);
  return {rowValues:rows};
 }};
 const page=await listMysqlEvents(session,'app',{limit:1,offset:3,timeoutMs:400});
 assert.deepEqual(calls[0][1],['app',2,3]);
 assert.equal(calls[0][2].timeoutMs,400);
 assert.doesNotMatch(calls[0][0],/EVENT_DEFINITION/);
 assert.deepEqual(page.events[0].schedule,{kind:'ONE TIME',executeAt:timestamp});
 assert.equal(page.nextOffset,4);
 const recurring=(await listMysqlEvents(session,'app')).events[1];
 assert.equal(recurring.status,'REPLICA_SIDE_DISABLED');
 assert.deepEqual(recurring.schedule,{kind:'RECURRING',intervalValue:"'1:15'",intervalField:'HOUR_MINUTE',
  starts:timestamp,ends:null});
 assert.ok(Object.isFrozen(recurring.schedule));
 rows=[first.map((value,index)=>index===4?null:value)];
 await assert.rejects(listMysqlEvents(session,'app'),e=>e.code==='PROTOCOL_ERROR');
});

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
live('MySQL event schedules retain their defining time zone and interval syntax',async()=>{
 const db=await connectDatabase({
  engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local'
 });
 let created=false;
 const schema='nbx_catalogue_events';
 try{
  await db.queryText('CREATE DATABASE nbx_catalogue_events');
  created=true;
  await db.queryText("SET SESSION time_zone='+05:30'");
  await db.queryText('CREATE EVENT nbx_catalogue_events.a_once ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY ON COMPLETION PRESERVE DISABLE DO SELECT 1');
  await db.queryText("CREATE EVENT nbx_catalogue_events.z_repeat ON SCHEDULE EVERY '1:15' HOUR_MINUTE STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DISABLE DO SELECT 1");
  const first=await listMysqlEvents(db,schema,{limit:1});
  assert.equal(first.nextOffset,1);
  const once=first.events[0];
  assert.equal(once.schedule.kind,'ONE TIME');
  assert.equal(once.timeZone,'+05:30');
  assert.equal(once.onCompletion,'PRESERVE');
  assert.equal(once.status,'DISABLED');

  await db.queryText("SET SESSION time_zone='+00:00', character_set_results='binary'");
  assert.deepEqual(await listMysqlEvents(db,schema,{limit:1}),first);
  const second=await listMysqlEvents(db,schema,{offset:first.nextOffset});
  const recurring=second.events[0];
  assert.equal(recurring.schedule.kind,'RECURRING');
  assert.equal(recurring.schedule.intervalField,'HOUR_MINUTE');
  assert.equal(recurring.schedule.intervalValue,"'1:15'");
  assert.equal(recurring.schedule.ends,null);
  assert.equal(recurring.timeZone,'+05:30');
  assert.equal(second.nextOffset,null);
 }finally{
  try{if(created)await db.queryText('DROP DATABASE nbx_catalogue_events');}
  finally{await db.close();}
 }
});
