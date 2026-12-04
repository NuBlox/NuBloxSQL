import assert from 'node:assert/strict';

export async function assertTemporalBoundaries(db){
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
  // Four rows at a fetch size of three leave the all-NULL row in a partial batch.
  const cursorRows=await db.withCursor(sql,[],async cursor=>{
    const rows=[];
    for await(const row of cursor)rows.push(row.values);
    return rows;
  },{fetchSize:3});
  assert.deepEqual(cursorRows,samples);
  assert.deepEqual((await db.query(sql)).rowValues,samples);
  // Fixed trusted precision integers only; no user data is interpolated.
  for(let precision=0;precision<=6;precision++){
    const suffix=precision?'.'+'123456'.slice(0,precision):'';
    const dt='2024-02-29 12:34:56'+suffix;
    const t='-26:03:04'+suffix;
    const cast=`SELECT CAST('${dt}' AS DATETIME(${precision})) AS dt, CAST('${t}' AS TIME(${precision})) AS t`;
    for(const result of [await db.query(cast),await db.queryText(cast)])
      assert.deepEqual(result.rowValues,[[dt,t]]);
  }
  assert.equal(db.closed,false);
}
