import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createDatabasePool} from '../dist/index.js';

const live=process.env.NUBLOX_LIVE_MYSQL==='1'?test:test.skip;
const target={engine:'mysql',host:'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),
  user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||'test-password',
  security:'isolated-local',timeoutMs:15000};
const database=process.env.MYSQL_DATABASE||'nublox_test';
const identity=async db=>(await db.query('SELECT DATABASE(), CONNECTION_ID()')).rowValues[0];

for(const configuredDatabase of [database,undefined]){
  live('pool isolates a changed default schema with '+(configuredDatabase?'a configured database':'no configured database'),async()=>{
    const pool=createDatabasePool({...target,database:configuredDatabase},{maxConnections:1});
    try{
      const initial=await pool.withConnection(identity);
      assert.equal(initial[0],configuredDatabase??null);
      assert.deepEqual(await pool.withConnection(identity),initial);
      const callbackValue=await pool.withConnection(async db=>{
        await db.queryText('SET SESSION session_track_schema=OFF, session_track_state_change=OFF');
        await db.queryText('USE information_schema');
        assert.deepEqual(await identity(db),['information_schema',initial[1]]);
        return 'completed';
      });
      assert.equal(callbackValue,'completed');
      assert.equal(pool.stats.discarded,1);
      const replacement=await pool.withConnection(identity);
      assert.equal(replacement[0],configuredDatabase??null);
      assert.notEqual(replacement[1],initial[1]);
      assert.deepEqual(await pool.withConnection(identity),replacement);
    }finally{await pool.close();}
  });
}
