import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {connectDatabase,createDatabasePool,readMysqlSessionCounters} from '../dist/index.js';

test('session counter snapshots require one exact unsigned value per native name',async()=>{
  const max='18446744073709551615';
  const rows=[
    ['Questions','6'], ['Created_tmp_disk_tables','0'], ['Bytes_sent',max],
    ['Com_stmt_close','3'], ['Com_stmt_fetch','4'], ['Bytes_received','123'],
    ['Com_stmt_execute','2'], ['Created_tmp_tables','7'], ['Com_stmt_prepare','1'],
    ['Com_stmt_reprepare','0']
  ];
  const options={signal:new AbortController().signal,timeoutMs:100};
  const session={info:{engine:'mysql'},queryText:async(sql,operation)=>{
    assert.match(sql,/^SHOW SESSION STATUS WHERE Variable_name IN \(/);
    assert.equal(operation,options);
    return {rowValues:rows.map(row=>row.map(value=>Buffer.from(value)))};
  }};
  const snapshot=await readMysqlSessionCounters(session,options);
  assert.deepEqual(snapshot,{
    bytesReceived:123n,bytesSent:BigInt(max),questions:6n,
    preparedStatementsPrepared:1n,preparedStatementsReprepared:0n,
    preparedStatementsExecuted:2n,preparedStatementsFetched:4n,
    preparedStatementsClosed:3n,internalTemporaryTables:7n,internalDiskTemporaryTables:0n
  });
  assert.ok(Object.isFrozen(snapshot));
  for(const changed of [rows.slice(1),[rows[1],...rows.slice(1)],
    [['Threads_connected','4'],...rows.slice(1)],[['Questions','-1'],...rows.slice(1)],
    [['Questions','18446744073709551616'],...rows.slice(1)],[['Questions','1\n'],...rows.slice(1)]]){
    await assert.rejects(readMysqlSessionCounters({...session,queryText:async()=>({rowValues:changed})}),
      {code:'PROTOCOL_ERROR'});
  }
  await assert.rejects(readMysqlSessionCounters({info:{engine:'other'}}),{code:'UNSUPPORTED_ENGINE'});
});

const tls=process.env.NUBLOX_LIVE_MYSQL_TLS==='1';
const live=tls||process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
function target(){
  const local={engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
    user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
    database:'nublox_test',security:'isolated-local'};
  return tls?{...local,port:Number(process.env.MYSQL_TLS_PORT||3307),security:'verified-tls',
    serverName:'localhost',ca:readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8')}:local;
}

live('native session counters track prepared commands on the current connection',async()=>{
  const pool=createDatabasePool(target(),{maxConnections:1});
  const independent=await connectDatabase(target());
  let expired;
  try {
    const unrelatedBefore=await readMysqlSessionCounters(independent);
    await pool.withConnection(async session=>{
      expired=session;
      await session.queryText("SET SESSION character_set_results='binary'");
      const before=await readMysqlSessionCounters(session);
      const stmt=await session.prepare('SELECT ?');
      try {
        await stmt.execute([1]);
        await stmt.execute([2]);
      } finally {await stmt.close();}
      const after=await readMysqlSessionCounters(session);
      const reprepares=after.preparedStatementsReprepared-before.preparedStatementsReprepared;
      assert.equal(after.preparedStatementsPrepared-before.preparedStatementsPrepared,1n+reprepares);
      assert.equal(after.preparedStatementsExecuted-before.preparedStatementsExecuted,2n);
      assert.equal(after.preparedStatementsClosed-before.preparedStatementsClosed,1n);
      assert.ok(after.bytesReceived>before.bytesReceived);
      assert.ok(after.bytesSent>before.bytesSent);
      assert.ok(after.questions>before.questions);
      for(const encoding of ["'latin1'",'NULL']){
        await session.queryText(`SET SESSION character_set_results=${encoding}`);
        const sample=await readMysqlSessionCounters(session);
        assert.equal(sample.preparedStatementsExecuted,after.preparedStatementsExecuted);
      }
    });
    await assert.rejects(readMysqlSessionCounters(expired),{code:'CONNECTION_CLOSED'});
    const unrelatedAfter=await readMysqlSessionCounters(independent);
    assert.equal(unrelatedAfter.preparedStatementsExecuted,unrelatedBefore.preparedStatementsExecuted);
  } finally {
    await independent.close();
    await pool.close();
  }
});
