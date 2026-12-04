import assert from 'node:assert/strict';

export async function assertUnicodeAndBinaryBoundaries(db){
  await db.queryText(`CREATE TEMPORARY TABLE nublox_unicode_prefix (
    id INT PRIMARY KEY, value TEXT CHARACTER SET utf8mb4, payload VARBINARY(16)
  )`);
  const samples=[
    ['\ufeff',Buffer.from([0xef,0xbb,0xbf])],
    ['\ufeffabc',Buffer.from([0,255,128,0])],
    ['\ufeff\ufeffé🚀',Buffer.alloc(0)],
    ['abc\ufeff',null],
    ['',Buffer.from([0])],
    [null,Buffer.from([255])],
    [null,null]
  ];
  for(const [id,values] of samples.entries())
    await db.query('INSERT INTO nublox_unicode_prefix VALUES (?,?,?)',[id,...values]);

  const select='SELECT value,payload,HEX(value) AS text_hex,HEX(payload) AS binary_hex FROM nublox_unicode_prefix ORDER BY id';
  const hex=value=>value===null?null:Buffer.from(value).toString('hex').toUpperCase();
  const expected=samples.map(([value,payload])=>[value,payload,hex(value),hex(payload)]);
  for(const result of [await db.query(select),await db.queryText(select)]){
    assert.deepEqual(result.rowValues,expected);
    assert.deepEqual(result.rows.map(row=>[row.value,row.payload,row.text_hex,row.binary_hex]),expected);
  }
  const cursorRows=await db.withCursor(select,[],async cursor=>{
    const rows=[];
    for await(const {row,values} of cursor){
      assert.deepEqual([row.value,row.payload,row.text_hex,row.binary_hex],values);
      rows.push(values);
    }
    return rows;
  },{fetchSize:3});
  assert.deepEqual(cursorRows,expected);
  assert.deepEqual((await db.query(select)).rowValues,expected);
  assert.equal(db.closed,false);
}
