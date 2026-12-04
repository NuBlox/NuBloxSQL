import assert from 'node:assert/strict';

export async function assertNumericDomains(db){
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
  const select='SELECT signed_m,unsigned_m,year_value,float_value,double_value FROM nublox_numeric_domains ORDER BY id';
  const assertColumns=columns=>{
   assert.equal(columns[0].type,9);
   assert.equal(columns[1].unsigned,true);
   assert.equal(columns[2].type,13);
  };
  for(const result of [await db.query(select),await db.queryText(select)]){
   assert.deepEqual(result.rowValues,samples);
   assertColumns(result.columns);
  }
  await db.withCursor(select,[],async cursor=>{
   assertColumns(cursor.columns);
   const rows=[];
   for await(const row of cursor)rows.push(row.values);
   assert.deepEqual(rows,samples);
  },{fetchSize:3});
  assert.deepEqual((await db.query(select)).rowValues,samples);
  assert.equal(db.closed,false);
}
