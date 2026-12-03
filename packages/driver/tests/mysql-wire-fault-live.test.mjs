import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {connectDatabase,createDatabasePool} from '../dist/index.js';
import {startMysqlFaultProxy} from './fixtures/mysql-fault-proxy.mjs';

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
const base={
  engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  database:'nublox_test',security:'isolated-local',timeoutMs:6000
};
async function runWithProxy(work){
  const proxy=await startMysqlFaultProxy(base.port);
  try{return await work(proxy,{...base,port:proxy.port});}
  finally{await proxy.close();}
}

live('corrupted MySQL response sequence returns PROTOCOL_ERROR and revokes prepared handle',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const db=await connectDatabase(target);
  const statement=await db.prepare('SELECT ? AS fault_value');
  try{
   proxy.arm('wrong-sequence');
   await assert.rejects(statement.execute([41]),error=>error.code==='PROTOCOL_ERROR');
   assert.equal(proxy.injected,1);
   assert.equal(db.closed,true);
   assert.equal(statement.closed,true);
   await assert.rejects(db.query('SELECT 1'),error=>error.code==='CONNECTION_CLOSED');
  }finally{await db.close();}
 });
});

live('partial server packet header fails closed, and no SQL is replayed',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const db=await connectDatabase(target);
  try{
   proxy.arm('truncate-header');
   await assert.rejects(db.query('SELECT ? AS broken',[21]),
     error=>error.code==='CONNECTION_CLOSED');
   assert.equal(db.closed,true);
   assert.equal(proxy.injected,1);
  }finally{await db.close();}
 });
});

live('mid-payload server reply is never interpreted as a successful query',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const db=await connectDatabase(target);
  try{
   proxy.arm('truncate-body');
   await assert.rejects(db.query('SELECT ? AS broken',[22]),
     error=>error.code==='CONNECTION_CLOSED');
   assert.equal(db.closed,true);
   assert.equal(proxy.injected,1);
  }finally{await db.close();}
 });
});

live('corrupt length header cannot return partial rows or retain an unsafe socket',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const db=await connectDatabase(target);
  try{
   proxy.arm('oversized-frame');
   await assert.rejects(db.query('SELECT ? AS broken',[23]),
     error=>error.code==='CONNECTION_CLOSED'||error.code==='PROTOCOL_ERROR');
   assert.equal(db.closed,true);
   assert.equal(proxy.injected,1);
  }finally{await db.close();}
 });
});

live('interrupted 17 MB parameter upload closes connection and never retries the write',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const db=await connectDatabase({...target,timeoutMs:20000});
  const statement=await db.prepare('SELECT OCTET_LENGTH(?) AS received');
  try{
   proxy.arm('drop-upload');
   await assert.rejects(statement.execute([Buffer.alloc(17_000_000,0x66)]),
     error=>error.code==='CONNECTION_CLOSED');
   assert.equal(proxy.injected,1,'only one command should have been interrupted');
   assert.equal(db.closed,true);
   assert.equal(statement.closed,true);
  }finally{await db.close();}
 });
});

live('24 concurrent pooled borrowers recover after one injected protocol failure without replay',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const pool=createDatabasePool(target,{
   maxConnections:1,acquireTimeoutMs:12000,healthCheckTimeoutMs:1500
  });
  try{
   const jobs=Array.from({length:24},(_,i)=>pool.withConnection(async lease=>{
    if(i===0)proxy.arm('wrong-sequence');
    return (await lease.query('SELECT ? AS ordinal',[i])).rows[0].ordinal;
   }));
   const results=await Promise.allSettled(jobs);
   assert.equal(results[0].status,'rejected');
   assert.equal(results[0].reason.code,'PROTOCOL_ERROR');
   assert.deepEqual(results.slice(1).map(r=>r.status),Array(23).fill('fulfilled'));
   assert.deepEqual(results.slice(1).map(r=>r.value),Array.from({length:23},(_,i)=>BigInt(i+1)));
   assert.equal(proxy.injected,1);
   assert.ok(pool.stats.created>=2,'fresh native socket must replace corrupted session');
   assert.ok(pool.stats.discarded>=1);
   assert.equal(pool.stats.pending,0);
   assert.ok(pool.stats.size<=1);
  }finally{await pool.close();}
 });
});

live('corrupt prepared response rejects execution but completes queued statement close',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const db=await connectDatabase(target);
  const statement=await db.prepare('SELECT ? AS interrupted');
  try{
   proxy.arm('wrong-sequence');
   const active=statement.execute([52]);
   void active.catch(()=>{});
   const closing=statement.close();
   await assert.rejects(active,error=>error.code==='PROTOCOL_ERROR');
   await closing;
   assert.equal(proxy.injected,1);
   assert.equal(statement.closed,true);
   assert.equal(db.closed,true);
   await assert.rejects(statement.execute([53]),error=>error.code==='CONNECTION_CLOSED');
   const healthy=await connectDatabase(target);
   try{
    assert.equal((await healthy.query('SELECT ? AS fresh',[54])).rows[0].fresh,54n);
   }finally{await healthy.close();}
  }finally{await db.close();}
 });
});

live('lost ROLLBACK acknowledgement cannot trigger a second rollback or a false success',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const db=await connectDatabase(target);
  const wire=db.stream;
  const originalSend=wire.send.bind(wire);
  let rollbackCommands=0;
  wire.send=async body=>{
    if(body[0]===0x03&&body.subarray(1).toString('ascii')==='ROLLBACK AND NO CHAIN NO RELEASE')
      rollbackCommands++;
    return originalSend(body);
  };
  try{
   await db.query('CREATE TEMPORARY TABLE nublox_rollback_fault (id INT PRIMARY KEY) ENGINE=InnoDB');
   await assert.rejects(db.transaction(async tx=>{
     await tx.query('INSERT INTO nublox_rollback_fault (id) VALUES (?)',[83]);
     // Only the subsequent ROLLBACK reply is corrupted; the INSERT was
     // acknowledged and must not be replayed on a replacement socket.
     proxy.arm('truncate-header');
     throw Error('trigger rollback');
   }),error=>error.code==='TRANSACTION_OUTCOME_UNKNOWN'&&
     /ROLLBACK acknowledgement/.test(error.message));
   assert.equal(proxy.injected,1);
   assert.equal(rollbackCommands,1,'never retry an unacknowledged rollback');
   assert.equal(db.closed,true);
   await assert.rejects(db.query('SELECT 1'),error=>error.code==='CONNECTION_CLOSED');
   const healthy=await connectDatabase(target);
   try{
     assert.equal((await healthy.query('SELECT ? AS recovered',[84])).rows[0].recovered,84n);
   }finally{await healthy.close();}
  }finally{await db.close();}
 });
});

live('truncated COMMIT OK with a valid frame and sequence cannot claim success',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const db=await connectDatabase(target);
  try{
   await assert.rejects(db.transaction(async tx=>{
    assert.equal((await tx.query('SELECT ? AS before_commit',[63])).rows[0].before_commit,63n);
    proxy.arm('short-ok');
    return 'must-not-be-confirmed';
   }),error=>error.code==='TRANSACTION_OUTCOME_UNKNOWN');
   assert.equal(proxy.injected,1);
   assert.equal(db.closed,true);
   await assert.rejects(db.query('SELECT 1'),error=>error.code==='CONNECTION_CLOSED');
  }finally{await db.close();}
 });
});

live('truncated ROLLBACK OK never certifies rollback or permits socket reuse',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const db=await connectDatabase(target);
  const wire=db.stream,originalSend=wire.send.bind(wire);
  let rollbacks=0;
  wire.send=async body=>{
   if(body[0]===3&&body.subarray(1).toString('ascii')==='ROLLBACK AND NO CHAIN NO RELEASE')rollbacks++;
   return originalSend(body);
  };
  try{
   await assert.rejects(db.transaction(async tx=>{
    assert.equal((await tx.query('SELECT ? AS before_rollback',[64])).rows[0].before_rollback,64n);
    proxy.arm('short-ok');
    throw Error('application requested rollback');
   }),error=>error.code==='TRANSACTION_OUTCOME_UNKNOWN');
   assert.equal(proxy.injected,1);
   assert.equal(rollbacks,1,'unconfirmed rollback cannot be resent');
   assert.equal(db.closed,true);
  }finally{await db.close();}
 });
});

live('incomplete COM_PING acknowledgement poisons the authenticated session',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const db=await connectDatabase(target);
  try{
   proxy.arm('short-ok');
   await assert.rejects(db.healthCheckForPool(3000),
     error=>error.code==='PROTOCOL_ERROR');
   assert.equal(proxy.injected,1);
   assert.equal(db.closed,true);
   await assert.rejects(db.query('SELECT 1'),error=>error.code==='CONNECTION_CLOSED');
  }finally{await db.close();}
 });
});

live('incomplete COM_RESET_CONNECTION acknowledgement cannot return a session to pool',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const db=await connectDatabase(target);
  try{
   proxy.arm('short-ok');
   await assert.rejects(db.resetForPool(),
     error=>error.code==='PROTOCOL_ERROR');
   assert.equal(proxy.injected,1);
   assert.equal(db.closed,true);
   await assert.rejects(db.query('SELECT 1'),error=>error.code==='CONNECTION_CLOSED');
  }finally{await db.close();}
 });
});

live('short but sequence-correct INSERT OK is never accepted as SQL success',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const db=await connectDatabase(target);
  let executes=0;
  const wire=db.stream,originalSend=wire.send.bind(wire);
  wire.send=async body=>{
   if(body[0]===0x17)executes++;
   return originalSend(body);
  };
  try{
   await db.query('CREATE TEMPORARY TABLE nublox_short_ok_insert (id INT PRIMARY KEY) ENGINE=InnoDB');
   const statement=await db.prepare('INSERT INTO nublox_short_ok_insert (id) VALUES (?)');
   executes=0; // Exclude earlier fixture DDL; count only the prepared INSERT.
   proxy.arm('short-ok');
   await assert.rejects(statement.execute([71]),
     error=>error.code==='PROTOCOL_ERROR');
   assert.equal(proxy.injected,1);
   assert.equal(executes,1,'uncertain INSERT must never be replayed');
   assert.equal(db.closed,true,'unconfirmed statement result invalidates transport');
   assert.equal(statement.closed,true,'prepared handle belongs to the poisoned socket');
   await assert.rejects(db.query('SELECT 1'),
     error=>error.code==='CONNECTION_CLOSED');
   const replacement=await connectDatabase(target);
   try{
    assert.equal((await replacement.query('SELECT ? AS healthy',[72])).rows[0].healthy,72n);
   }finally{await replacement.close();}
  }finally{await db.close();}
 });
});

live('pooled session with incomplete prepared DML OK is discarded before another borrower',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const pool=createDatabasePool(target,{
   maxConnections:1,acquireTimeoutMs:8000,healthCheckTimeoutMs:2000
  });
  try{
   await assert.rejects(pool.withConnection(async lease=>{
    await lease.query('CREATE TEMPORARY TABLE nublox_short_ok_pool (id INT PRIMARY KEY) ENGINE=InnoDB');
    const statement=await lease.prepare('INSERT INTO nublox_short_ok_pool (id) VALUES (?)');
    proxy.arm('short-ok');
    await statement.execute([73]);
   }),error=>error.code==='PROTOCOL_ERROR');
   assert.equal(proxy.injected,1);
   assert.ok(pool.stats.discarded>=1,'unsafe connection must leave pool');
   const result=await pool.withConnection(async lease=>
    (await lease.query('SELECT ? AS recovered',[74])).rows[0].recovered
   );
   assert.equal(result,74n);
   assert.ok(pool.stats.created>=2,'a new authenticated socket must replace the invalid one');
   assert.equal(pool.stats.pending,0);
   assert.ok(pool.stats.size<=1);
  }finally{await pool.close();}
 });
});

live('malformed COM_STMT_PREPARE_OK fails closed before exposing a prepared handle',async()=>{
 for(const mode of ['prepare-trailing-byte','prepare-invalid-reserved']){
  await runWithProxy(async(proxy,target)=>{
   const db=await connectDatabase(target);
   const send=db.stream.send.bind(db.stream);
   let prepares=0;
   db.stream.send=async body=>{
    if(body[0]===0x16)prepares++;
    return send(body);
   };
   try{
    proxy.arm(mode);
    await assert.rejects(db.prepare('SELECT ? AS rejected'),
      error=>error.code==='PROTOCOL_ERROR');
    assert.equal(proxy.injected,1);
    assert.equal(prepares,1,'invalid acknowledgement cannot retry prepare');
    assert.equal(db.closed,true,'invalid prepare response must retire socket');
    await assert.rejects(db.query('SELECT 1'),
      error=>error.code==='CONNECTION_CLOSED');
    const fresh=await connectDatabase(target);
    try{
      const stmt=await fresh.prepare('SELECT ? AS accepted');
      try{
       assert.equal((await stmt.execute([81])).rows[0].accepted,81n);
      }finally{await stmt.close();}
    }finally{await fresh.close();}
   }finally{await db.close();}
  });
 }
});

live('pool discards an invalid preparation acknowledgement before the next borrower',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const pool=createDatabasePool(target,{
   maxConnections:1,acquireTimeoutMs:8000,healthCheckTimeoutMs:2000
  });
  try{
   await assert.rejects(pool.withConnection(async lease=>{
     proxy.arm('prepare-invalid-reserved');
     await lease.prepare('SELECT ? AS rejected');
   }),error=>error.code==='PROTOCOL_ERROR');
   assert.equal(proxy.injected,1);
   assert.ok(pool.stats.discarded>=1);
   const result=await pool.withConnection(async lease=>{
     const stmt=await lease.prepare('SELECT ? AS recovered');
     try{return (await stmt.execute([82])).rows[0].recovered;}
     finally{await stmt.close();}
   });
   assert.equal(result,82n);
   assert.ok(pool.stats.created>=2,'pool must use a new native session');
   assert.ok(pool.stats.size<=1);
   assert.equal(pool.stats.pending,0);
  }finally{await pool.close();}
 });
});

live('server ERR during prepared metadata retires the socket and cannot expose a handle',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const db=await connectDatabase(target);
  const originalSend=db.stream.send.bind(db.stream);
  let prepares=0,closes=0;
  db.stream.send=async body=>{
   if(body[0]===0x16)prepares++;
   if(body[0]===0x19)closes++;
   return originalSend(body);
  };
  try{
   proxy.arm('prepare-metadata-error');
   await assert.rejects(db.prepare('SELECT ? AS parameter_metadata'),
     error=>error.code==='DATABASE_ERROR'&&
       error.vendorCode===1096&&error.sqlState==='HY000');
   assert.equal(proxy.injected,1);
   assert.equal(prepares,1,'unconfirmed prepare may not be replayed');
   assert.equal(closes,0,'COM_STMT_CLOSE must not enter an unfinished metadata exchange');
   assert.equal(db.closed,true,'partial metadata must poison the authenticated socket');
   await assert.rejects(db.query('SELECT 1'),error=>error.code==='CONNECTION_CLOSED');
   const replacement=await connectDatabase(target);
   try{
    const statement=await replacement.prepare('SELECT ? AS recovered');
    try{
     assert.equal((await statement.execute([85])).rows[0].recovered,85n);
    }finally{await statement.close();}
   }finally{await replacement.close();}
  }finally{await db.close();}
 });
});

live('pooled metadata error discards native session and gives next borrower a fresh socket',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const pool=createDatabasePool(target,{
   maxConnections:1,acquireTimeoutMs:8000,healthCheckTimeoutMs:2000
  });
  try{
   await assert.rejects(pool.withConnection(async lease=>{
    proxy.arm('prepare-metadata-error');
    await lease.prepare('SELECT ? AS metadata_broken');
   }),error=>error.code==='DATABASE_ERROR');
   assert.equal(proxy.injected,1);
   assert.ok(pool.stats.discarded>=1,'failed metadata session cannot return to pool');
   const recovered=await pool.withConnection(async lease=>{
    const stmt=await lease.prepare('SELECT ? AS value');
    try{return (await stmt.execute([86])).rows[0].value;}
    finally{await stmt.close();}
   });
   assert.equal(recovered,86n);
   assert.ok(pool.stats.created>=2,'next borrower must receive a newly authenticated session');
   assert.ok(pool.stats.size<=1);
   assert.equal(pool.stats.pending,0);
  }finally{await pool.close();}
 });
});

live('server ERR after prepared result header cannot preserve an unsafe native connection',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const db=await connectDatabase(target);
  const originalSend=db.stream.send.bind(db.stream);
  let executions=0,closes=0;
  db.stream.send=async body=>{
   if(body[0]===0x17)executions++;
   if(body[0]===0x19)closes++;
   return originalSend(body);
  };
  const statement=await db.prepare('SELECT ? AS partial_metadata');
  try{
   proxy.arm('execute-metadata-error');
   await assert.rejects(statement.execute([117]),error=>
     error.code==='DATABASE_ERROR'&&error.vendorCode===1096&&error.sqlState==='HY000');
   assert.equal(proxy.injected,1);
   assert.equal(executions,1,'the application query cannot be replayed');
   assert.equal(closes,0,'do not send COM_STMT_CLOSE into unfinished result metadata');
   assert.equal(db.closed,true,'server error after a result prefix invalidates the socket');
   assert.equal(statement.closed,true,'prepared handle is revoked with the native session');
   await assert.rejects(db.query('SELECT 1'),error=>error.code==='CONNECTION_CLOSED');
   const replacement=await connectDatabase(target);
   try{
    assert.equal((await replacement.query('SELECT ? AS healthy',[118])).rows[0].healthy,118n);
   }finally{await replacement.close();}
  }finally{await statement.close();await db.close();}
 });
});

live('pooled mid-result server ERR discards the connection and never replays the statement',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const pool=createDatabasePool(target,{
   maxConnections:1,acquireTimeoutMs:8000,healthCheckTimeoutMs:2000
  });
  try{
   await assert.rejects(pool.withConnection(async lease=>{
    const statement=await lease.prepare('SELECT ? AS incomplete');
    proxy.arm('execute-metadata-error');
    await statement.executeResults([119]);
   }),error=>error.code==='DATABASE_ERROR');
   assert.equal(proxy.injected,1);
   assert.ok(pool.stats.discarded>=1,'incomplete response cannot return to idle pool');
   const recovered=await pool.withConnection(async lease=>
     (await lease.query('SELECT ? AS recovered',[120])).rows[0].recovered);
   assert.equal(recovered,120n);
   assert.ok(pool.stats.created>=2,'a new authenticated session must replace the poisoned one');
   assert.equal(pool.stats.pending,0);
   assert.ok(pool.stats.size<=1);
  }finally{await pool.close();}
 });
});

const tls=process.env.NUBLOX_LIVE_MYSQL_TLS==='1';
(tls?test:live)('ordinary first-packet SQL errors remain recoverable on an existing prepared handle',async()=>{
 const target=tls?{
  ...base,port:Number(process.env.MYSQL_TLS_PORT||3307),security:'verified-tls',
  serverName:'localhost',ca:readFileSync(process.env.NUBLOX_TLS_CA_FILE,'utf8')
 }:base;
 const db=await connectDatabase(target);
 try{
  assert.equal(db.info.transport,target.security);
  await db.query('CREATE TEMPORARY TABLE nublox_first_packet_error (id INT PRIMARY KEY) ENGINE=InnoDB');
  const statement=await db.prepare('INSERT INTO nublox_first_packet_error (id) VALUES (?)');
  try{
   assert.equal((await statement.execute([121])).affectedRows,1);
   const duplicate={code:'DATABASE_ERROR',vendorCode:1062,sqlState:'23000'};
   await assert.rejects(statement.execute([121]),duplicate);
   await assert.rejects(db.queryText('INSERT INTO nublox_first_packet_error (id) VALUES (121)'),duplicate);
   assert.equal(statement.closed,false);
   assert.equal(db.closed,false,'normal SQL constraint error must not destroy a healthy session');
   assert.equal((await statement.execute([122])).affectedRows,1);
   assert.deepEqual((await db.queryText('SELECT id FROM nublox_first_packet_error ORDER BY id')).rowValues,
     [[121],[122]]);
  }finally{await statement.close();}
 }finally{await db.close();}
});

live('cursor fetch error after one row retires native session without unsafe close',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const db=await connectDatabase(target);
  const send=db.stream.send.bind(db.stream);
  let fetches=0,closes=0,escaped;
  db.stream.send=async body=>{
   if(body[0]===0x1c)fetches++;
   if(body[0]===0x19)closes++;
   return send(body);
  };
  try{
   await assert.rejects(db.withCursor(
    'SELECT n AS value FROM (SELECT 1 n UNION ALL SELECT 2 UNION ALL SELECT 3) t ORDER BY n',
    [],async cursor=>{
     escaped=cursor;
     proxy.arm('cursor-mid-fetch-error');
     await cursor.next();
    },{fetchSize:3}),error=>
      error.code==='DATABASE_ERROR'&&error.vendorCode===1096&&error.sqlState==='HY000');
   assert.equal(proxy.injected,1);
   assert.equal(fetches,1,'a partially received cursor batch must not be replayed');
   assert.equal(closes,0,'no COM_STMT_CLOSE into incomplete fetch response');
   assert.equal(db.closed,true,'mid-batch server ERR must retire physical connection');
   assert.equal(escaped.closed,true,'cursor is revoked when session closes');
   await assert.rejects(db.query('SELECT 1'),error=>error.code==='CONNECTION_CLOSED');
   const fresh=await connectDatabase(target);
   try{
    assert.equal((await fresh.query('SELECT ? AS recovered',[131])).rows[0].recovered,131n);
   }finally{await fresh.close();}
  }finally{await db.close();}
 });
});

live('pooled cursor mid-fetch ERR cannot contaminate the next borrower',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const pool=createDatabasePool(target,{
   maxConnections:1,acquireTimeoutMs:8000,healthCheckTimeoutMs:2000
  });
  try{
   await assert.rejects(pool.withConnection(async lease=>{
    await lease.withCursor(
     'SELECT n AS value FROM (SELECT 1 n UNION ALL SELECT 2 UNION ALL SELECT 3) t ORDER BY n',
     [],async cursor=>{
      proxy.arm('cursor-mid-fetch-error');
      await cursor.next();
     },{fetchSize:3});
   }),error=>error.code==='DATABASE_ERROR');
   assert.equal(proxy.injected,1);
   assert.ok(pool.stats.discarded>=1,'poisoned session must not return to idle');
   const recovered=await pool.withConnection(async lease=>
     (await lease.query('SELECT ? AS recovered',[132])).rows[0].recovered);
   assert.equal(recovered,132n);
   assert.ok(pool.stats.created>=2,'next borrower must get a new native session');
   assert.ok(pool.stats.size<=1);
   assert.equal(pool.stats.pending,0);
  }finally{await pool.close();}
 });
});

live('cursor metadata ERR after result header retires socket before fetch or close',async()=>{
 await runWithProxy(async(proxy,target)=>{
  const db=await connectDatabase(target);
  const send=db.send.bind(db);
  const wireSend=db.stream.send.bind(db.stream);
  let executes=0,fetches=0,closes=0;
  db.send=async body=>{
   if(body[0]===0x17)proxy.arm('execute-metadata-error');
   return send(body);
  };
  db.stream.send=async body=>{
   if(body[0]===0x17)executes++;
   if(body[0]===0x1c)fetches++;
   if(body[0]===0x19)closes++;
   return wireSend(body);
  };
  try{
   await assert.rejects(db.withCursor('SELECT ? AS cursor_metadata',[133],
     async cursor=>{await cursor.next();},{fetchSize:1}),error=>
       error.code==='DATABASE_ERROR'&&error.vendorCode===1096&&error.sqlState==='HY000');
   assert.equal(proxy.injected,1);
   assert.equal(executes,1,'cursor execute must not be replayed');
   assert.equal(fetches,0,'no cursor fetch after failed metadata');
   assert.equal(closes,0,'no close into incomplete metadata');
   assert.equal(db.closed,true);
  }finally{db.send=send;db.stream.send=wireSend;await db.close();}
 });
});
