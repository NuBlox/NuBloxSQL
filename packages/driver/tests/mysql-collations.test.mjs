import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  ADDITIONAL_MYSQL_COLLATIONS,decodeMysqlText
} from '../dist/vendors/mysql/collations.js';
import {binaryValues} from '../dist/vendors/mysql/types.js';
import {hasOnlyUtf8mb4TextColumns,planTextFields,textValues} from '../dist/vendors/mysql/text-results.js';
import {T,size,sized} from '../dist/vendors/mysql/protocol/primitives.js';

const column=(charset,type=T.VAR_STRING)=>({
  name:'international',type,charset,length:255,flags:0,decimals:0,
  unsigned:false,schema:null,table:null,originalName:null,originalTable:null
});
const binaryRow=(bytes)=>Buffer.concat([Buffer.from([0,0]),sized(bytes)]);
const textRow=bytes=>Buffer.concat([size(bytes.length),bytes]);

test('additional mapping is immutable, unique and excludes binary pseudo-collation',()=>{
  const ids=ADDITIONAL_MYSQL_COLLATIONS.map(([id])=>id);
  assert.equal(new Set(ids).size,ids.length);
  assert.ok(!ids.includes(63));
  assert.ok(Object.isFrozen(ADDITIONAL_MYSQL_COLLATIONS));
  assert.ok(ADDITIONAL_MYSQL_COLLATIONS.every(Object.isFrozen));
});

test('CJK and legacy European collations decode identically in both MySQL protocols',()=>{
  const cases=[
    [1,Buffer.from([0xa4,0xa4]),'中'],    // big5
    [13,Buffer.from([0x93,0xfa]),'日'],   // sjis
    [95,Buffer.from([0x93,0xfa]),'日'],   // cp932
    [19,Buffer.from([0xc7,0xd1]),'한'],   // euckr
    [24,Buffer.from([0xd6,0xd0]),'中'],   // gb2312
    [28,Buffer.from([0xd6,0xd0]),'中'],   // gbk
    [248,Buffer.from([0xd6,0xd0]),'中'],  // gb18030
    [9,Buffer.from([0xa3]),'Ł'],         // latin2
    [26,Buffer.from([0xc8]),'Č'],        // cp1250
    [14,Buffer.from([0xdf]),'Я'],        // cp1251
    [25,Buffer.from([0xc1]),'Α'],        // greek
    [30,Buffer.from([0xfd]),'ı'],        // latin5
    [16,Buffer.from([0xe0]),'א'],        // hebrew
    [57,Buffer.from([0xc7]),'ا']         // cp1256
  ];
  for(const [id,bytes,expected] of cases){
    assert.equal(decodeMysqlText(bytes,id),expected,'collation '+id);
    assert.equal(binaryValues(binaryRow(bytes),[column(id)])[0],expected);
    assert.equal(textValues(textRow(bytes),[column(id)])[0],expected);
  }
});

test('MySQL CP1250 Croatian and Polish collations decode in both row protocols',()=>{
  const bytes=Buffer.from([0x41,0xc8,0xa3,0x5a]);
  for(const id of [44,99]){
    assert.equal(binaryValues(binaryRow(bytes),[column(id)])[0],'AČŁZ');
    assert.equal(textValues(textRow(bytes),[column(id)])[0],'AČŁZ');
  }
});

test('MySQL legacy single-byte collations reject unassigned bytes in both row protocols',()=>{
  for(const [ids,unassigned] of [
    [[26,34,44,66,99],[0x81,0x83,0x88,0x90,0x98]],
    [[14,23,50,51,52],[0x98]],
    [[57,67],[0x8a,0x8f,0x98,0x9a,0x9f,0xaa,0xc0,0xff]],
    [[25,70],[0xa4,0xa5,0xaa,0xae,0xd2,0xff]]
  ]){
    for(const id of ids){
      for(const byte of unassigned){
        const bytes=Buffer.from([0x41,byte,0x5a]);
        assert.throws(()=>binaryValues(binaryRow(bytes),[column(id)]),/Unassigned byte/);
        assert.throws(()=>textValues(textRow(bytes),[column(id)]),{code:'PROTOCOL_ERROR'});
      }
    }
  }
});

test('MySQL Cyrillic collations preserve OEM controls and glyphs in both row protocols',()=>{
  for(const [ids,hex,expected] of [
    [[36,68],'411a1c7ffcfd425a','A\x1a\x1c\x7fⁿ²BZ'],
    [[7,74],'41f2d5d3d3cbc9ca5a','AРусскийZ'],
    [[22,75],'4195a4aeb4be5a','A•є╝Є╬Z']
  ]){
    const bytes=Buffer.from(hex,'hex');
    for(const id of ids){
      assert.deepEqual(binaryValues(binaryRow(bytes),[column(id)]),[expected]);
      assert.deepEqual(textValues(textRow(bytes),[column(id)]),[expected]);
    }
  }
});

test('MySQL DOS and Thai collations preserve distinct glyphs in both row protocols',()=>{
  for(const [ids,hex,expected] of [
    [[4,80],'41809fdae0ff5a','AÇƒ┌Ó\u00a0Z'],
    [[40,81],'41809fdae0ff5a','AÇč┌Ó\u00a0Z'],
    [[18,89],'41809fa0a1dadbdee0fbfcff5a','A\x80\x9f�กฺ��เ๛��Z']
  ]){
    const bytes=Buffer.from(hex,'hex');
    for(const id of ids){
      assert.deepEqual(binaryValues(binaryRow(bytes),[column(id)]),[expected]);
      assert.deepEqual(textValues(textRow(bytes),[column(id)]),[expected]);
    }
  }
});

test('Remaining MySQL single-byte collations preserve native glyphs and encoding limits',()=>{
  for(const [ids,hex,expected] of [
    [[32, 64],'a4a5a9abacff',")(.,-'"],
    [[3, 69],'a3c6e6','£Ææ'],
    [[92, 93],'c0c180','აბ€'],
    [[6, 72],'a1c0fa','Àâº'],
    [[37, 73],'8081a8','Čüš'],
    [[38, 43],'80a0ed','Ä†Ū'],
    [[39, 53],'80a0ed','Ä†Ì'],
    [[10, 82],'405b5c5d5e607b7c7d7e','ÉÄÖÅÜéäöåü']
  ]){
    const bytes=Buffer.from(hex,'hex');
    for(const id of ids){
      assert.deepEqual(binaryValues(binaryRow(bytes),[column(id)]),[expected]);
      assert.deepEqual(textValues(textRow(bytes),[column(id)]),[expected]);
    }
  }
  for(const [id,byte] of [[3,0xa4],[92,0x81],[6,0xff],[10,0x7f],[82,0x80]]){
    const bytes=Buffer.from([0x41,byte]);
    assert.throws(()=>binaryValues(binaryRow(bytes),[column(id)]));
    assert.throws(()=>textValues(textRow(bytes),[column(id)]),{code:'PROTOCOL_ERROR'});
  }
});

test('Baltic collation IDs preserve their byte repertoire in both row protocols',()=>{
  for(const [ids,bytes,expected] of [
    [[20,41,42,79],Buffer.from([0x81,0xa1,0xa5,0xc0,0xff]),'\u0081”„Ą’'],
    [[29,58,59],Buffer.from([0x80,0xc0,0xff]),'€Ą˙']
  ]){
    for(const id of ids){
      assert.equal(binaryValues(binaryRow(bytes),[column(id)])[0],expected);
      assert.equal(textValues(textRow(bytes),[column(id)])[0],expected);
    }
  }
  for(const byte of [0x81,0x83,0x88,0x8a,0x8c,0x90,0x98,0x9a,0x9c,0x9f,0xa1,0xa5]){
    const bytes=Buffer.from([0x41,byte,0x5a]);
    assert.throws(()=>binaryValues(binaryRow(bytes),[column(59)]),/Unassigned byte/);
    assert.throws(()=>textValues(textRow(bytes),[column(59)]),{code:'PROTOCOL_ERROR'});
  }
});

test('UCS-2, UTF-16 BE/LE, and UTF-32 BE preserve supplementary codepoints',()=>{
  const pairs=[
    [35,Buffer.from([0x4e,0x2d]),'中'],
    [54,Buffer.from([0x00,0x41,0xd8,0x3d,0xde,0x80]),'A🚀'],
    [56,Buffer.from([0x41,0x00,0x3d,0xd8,0x80,0xde]),'A🚀'],
    [60,Buffer.from([0,0,0,0x41,0,1,0xf6,0x80]),'A🚀']
  ];
  for(const [id,bytes,expected] of pairs){
    assert.equal(decodeMysqlText(bytes,id),expected);
    assert.equal(binaryValues(binaryRow(bytes),[column(id)])[0],expected);
    assert.equal(textValues(textRow(bytes),[column(id)])[0],expected);
  }
  assert.equal(decodeMysqlText(Buffer.alloc(0),54),'');
});

test('MySQL Unicode language collations keep encoding-specific validation in both protocols',()=>{
  for(const [ids,valid,expected,malformed] of [
    [[76,223],'e4b8ad','中','f09f9a80'],
    [[128,151,159],'4e2d','中','d800dc00'],
    [[101,124],'feffd83dde80','\uFEFF🚀','d83d0041'],
    [[160,183],'0000feff0010ffff','\uFEFF\u{10FFFF}','00110000']
  ]){
    for(const id of ids){
      const bytes=Buffer.from(valid,'hex');
      assert.deepEqual(binaryValues(binaryRow(bytes),[column(id)]),[expected]);
      assert.deepEqual(textValues(textRow(bytes),[column(id)]),[expected]);
      const invalid=Buffer.from(malformed,'hex');
      assert.throws(()=>binaryValues(binaryRow(invalid),[column(id)]));
      assert.throws(()=>textValues(textRow(invalid),[column(id)]),{code:'PROTOCOL_ERROR'});
    }
  }
});

test('ASCII is strict and latin1 decodes MySQL Windows-1252 repertoire',()=>{
  for(const id of [11,65]){
    assert.equal(decodeMysqlText(Buffer.from([0,65,127]),id),'\0A\x7f');
    assert.throws(()=>decodeMysqlText(Buffer.from([0x80]),id),/Non-ASCII/);
  }
  for(const id of [5,8,15,31,47,48,49,94])
    assert.equal(decodeMysqlText(Buffer.from([0x80,0xe9]),id),'€é');
});

test('invalid/truncated multibyte sequences and unpaired Unicode scalars fail',()=>{
  const corrupt=[
    [1,Buffer.from([0xa4])],
    [13,Buffer.from([0x93])],
    [28,Buffer.from([0xd6])],
    [248,Buffer.from([0x81])],
    [35,Buffer.from([0xd8,0x3d])],
    [54,Buffer.from([0x00])],
    [54,Buffer.from([0xd8,0x3d])],
    [54,Buffer.from([0xdc,0x00])],
    [54,Buffer.from([0xd8,0x3d,0x00,0x41])],
    [56,Buffer.from([0x00,0xdc])],
    [56,Buffer.from([0x3d,0xd8,0x00,0x00])],
    [60,Buffer.from([0,1,0xf6])],
    [60,Buffer.from([0,0,0xd8,0x00])],
    [60,Buffer.from([0,0x11,0,0])]
  ];
  for(const [id,bytes] of corrupt){
    assert.throws(()=>decodeMysqlText(bytes,id),undefined,
      'bad bytes '+bytes.toString('hex')+' at collation '+id);
    assert.throws(()=>textValues(textRow(bytes),[column(id)]),
      error=>error.code==='PROTOCOL_ERROR');
    assert.throws(()=>binaryValues(binaryRow(bytes),[column(id)]));
  }
  for(const id of [0,100,125,126,127,152,158,184,191,216,251,254,324,65535])
    assert.throws(()=>decodeMysqlText(Buffer.from('a'),id),
      /Unsupported MySQL result character-set/);
});

test('raw binary collation stays bytes, including invalid text encodings',()=>{
  const value=Buffer.from([0,0xff,0x80,0x41]);
  assert.deepEqual(binaryValues(binaryRow(value),[column(63,T.BLOB)])[0],
    value);
  assert.deepEqual(textValues(textRow(value),[column(63,T.VAR_STRING)])[0],
    value);
});

test('UTF-8 leading U+FEFF remains data in both row protocols',()=>{
  const values=['\ufeff','\ufeffabc','\ufeff\ufeffé','abc\ufeff',''];
  for(const id of [33,45,46,83,192,224,255,309]){
    for(const value of values){
      const bytes=Buffer.from(value,'utf8');
      assert.equal(decodeMysqlText(bytes,id),value,'collation '+id);
      assert.equal(binaryValues(binaryRow(bytes),[column(id)])[0],value);
      assert.equal(textValues(textRow(bytes),[column(id)])[0],value);
    }
  }
  const unicode='\ufeffé🚀';
  const bytes=Buffer.from(unicode);
  for(const type of [T.ENUM,T.SET]){
    assert.equal(binaryValues(binaryRow(bytes),[column(63,type)])[0],unicode);
    assert.equal(textValues(textRow(bytes),[column(63,type)])[0],unicode);
  }
  const corrupt=Buffer.from([0xef,0xbb,0xbf,0xff]);
  assert.throws(()=>decodeMysqlText(corrupt,45));
  assert.throws(()=>binaryValues(binaryRow(corrupt),[column(45)]));
  assert.throws(()=>textValues(textRow(corrupt),[column(45)]),e=>e.code==='PROTOCOL_ERROR');
  // A binary-collated byte column is still bytes, not decoded text.
  assert.deepEqual(binaryValues(binaryRow(bytes),[column(63)])[0],bytes);
  assert.deepEqual(textValues(textRow(bytes),[column(63)])[0],bytes);
});

test('UTF8MB3 accepts BMP scalars but rejects supplementary characters across both row protocols',()=>{
 const valid='\ufeffAé中\ufffd\uffff';
 const supplementary=['🚀','\u{10000}','\u{10ffff}'];
 for(const id of [33,83,...Array.from({length:24},(_,i)=>192+i)]){
  const raw=Buffer.from(valid);
  assert.equal(decodeMysqlText(raw,id),valid);
  assert.deepEqual(binaryValues(binaryRow(raw),[column(id)]),[valid]);
  assert.deepEqual(textValues(textRow(raw),[column(id)]),[valid]);
  for(const value of supplementary){
   const raw=Buffer.from(value);
   assert.throws(()=>decodeMysqlText(raw,id),/utf8mb3/);
   assert.throws(()=>binaryValues(binaryRow(raw),[column(id)]),/utf8mb3/);
   assert.throws(()=>textValues(textRow(raw),[column(id)]),e=>e.code==='PROTOCOL_ERROR');
  }
 }
 for(const id of [45,46,224,247,255,256,271,273,275,277,294,296,298,300,303,309])
  for(const value of supplementary)assert.equal(decodeMysqlText(Buffer.from(value),id),value);
});

test('UTF8MB4 collation registry rejects unassigned IDs in the documented 0900 range',()=>{
 const gaps=new Set([272,276,295,299,301,302]);
 const value='é🚀';
 const raw=Buffer.from(value);
 for(let id=255;id<=323;id++){
  if(gaps.has(id)){
   assert.throws(()=>decodeMysqlText(raw,id),/Unsupported MySQL result character-set/);
   assert.throws(()=>binaryValues(binaryRow(raw),[column(id)]));
   assert.throws(()=>textValues(textRow(raw),[column(id)]),e=>e.code==='PROTOCOL_ERROR');
  }else{
   assert.equal(decodeMysqlText(raw,id),value);
   assert.deepEqual(binaryValues(binaryRow(raw),[column(id)]),[value]);
   assert.deepEqual(textValues(textRow(raw),[column(id)]),[value]);
  }
 }
});

test('every MySQL latin1 byte has its exact scalar across all eight collations and both row protocols',()=>{
 // Independent literal reference, including the five preserved C1 codes.
 const middle='€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';
 assert.equal(middle.length,32);
 const expected=Array.from({length:128},(_,i)=>String.fromCharCode(i)).join('')+
  middle+Array.from({length:96},(_,i)=>String.fromCharCode(160+i)).join('');
 const bytes=Buffer.from(Array.from({length:256},(_,i)=>i));
 for(const id of [5,8,15,31,47,48,49,94]){
  for(let i=0;i<256;i++)
   assert.equal(decodeMysqlText(bytes.subarray(i,i+1),id),expected[i],
    'collation '+id+' byte '+i.toString(16));
  assert.equal(decodeMysqlText(bytes,id),expected);
  assert.deepEqual(binaryValues(binaryRow(bytes),[column(id)]),[expected]);
  assert.deepEqual(textValues(textRow(bytes),[column(id)]),[expected]);
  assert.equal(decodeMysqlText(Buffer.alloc(0),id),'');
 }
 const repeated=Buffer.alloc(1024*1024,0x80);
 assert.equal(decodeMysqlText(repeated,8),'€'.repeat(repeated.length));
 assert.deepEqual(binaryValues(binaryRow(bytes),[column(63,T.BLOB)]),[bytes]);
});

test('MySQL Latin5, Greek and Hebrew use native Unicode byte mappings',()=>{
 const controls=Buffer.from(Array.from({length:32},(_,index)=>index+0x80));
 for(const collation of [30,78]){
  assert.equal(decodeMysqlText(controls,collation),controls.toString('latin1'));
  assert.equal(decodeMysqlText(Buffer.from([0xd0,0xdd,0xde,0xf0,0xfd,0xfe]),collation),'ĞİŞğış');
 }
 for(const collation of [25,70])
  assert.equal(decodeMysqlText(Buffer.from([0xa1,0xa2]),collation),'ʽʼ');
 for(const collation of [16,71])
  assert.equal(decodeMysqlText(Buffer.from([0xaf]),collation),'‾');
});

test('SJIS and GB2312 keep distinct MySQL mappings from their decoder aliases',()=>{
 const sjis=Buffer.from('5c815f81608161817c8191819281ca7e','hex');
 for(const id of [13,88])assert.equal(decodeMysqlText(sjis,id),'\\\\〜‖−¢£¬~');
 for(const id of [24,86])
  assert.equal(decodeMysqlText(Buffer.from('61a1a4a1aa62','hex'),id),'a・―b');
 assert.throws(()=>decodeMysqlText(Buffer.from('fa40','hex'),13),/SJIS byte/);
 assert.equal(decodeMysqlText(Buffer.from('fa40','hex'),95),'ⅰ');
});

test('vendor extensions distinguish legacy Big5, EUC-KR and GB18030 from runtime tables',()=>{
  const cases=[
    [1,'61a145a15ac6a5c7e9a4a462','a•�ぁ①中b'],
    [13,'611a1c7f93fa62','a\x1a\x1c\x7f日b'],
    [95,'611a1c7f93fa62','a\x1a\x1c\x7f日b'],
    [19,'61a2e6a2e7c7d162','a€®한b'],
    [248,'61a3a0a6d9843182369439fc36fe5962','a\ue5e5\ue78d\ufe10😀\ue81eb']
  ];
  for(const [id,hex,expected] of cases){
    const bytes=Buffer.from(hex,'hex');
    assert.equal(decodeMysqlText(bytes,id),expected);
    assert.equal(binaryValues(binaryRow(bytes),[column(id)])[0],expected);
    assert.equal(textValues(textRow(bytes),[column(id)])[0],expected);
  }
  for(const [id,hex] of [[1,'8140'],[1,'a180'],[19,'815b'],[19,'a140'],[24,'8140'],[24,'a140']])
    assert.throws(()=>decodeMysqlText(Buffer.from(hex,'hex'),id),/Invalid MySQL/);
  for(const [id,hex] of [[1,'c840'],[13,'8740'],[24,'a2a1'],[28,'a140'],[19,'c9a1']]){
    const bytes=Buffer.from(hex,'hex');
    assert.throws(()=>decodeMysqlText(bytes,id),/Invalid MySQL/);
    assert.throws(()=>binaryValues(binaryRow(bytes),[column(id)]));
    assert.throws(()=>textValues(textRow(bytes),[column(id)]),error=>error.code==='PROTOCOL_ERROR');
  }
  for(const [id,byte] of [[1,0xff],[19,0x81],[24,0x80]])
    assert.throws(()=>decodeMysqlText(Buffer.from([byte]),id),/MySQL/);
  for(const id of [28,248])assert.throws(()=>decodeMysqlText(Buffer.from([0x80]),id),/Invalid MySQL/);
  for(const hex of ['a3a09439','943984ffa3a0','94ff39fc36a3a0'])
    assert.throws(()=>decodeMysqlText(Buffer.from(hex,'hex'),248));
});

test('MySQL UJIS preserves kana, both character planes and native Unicode mappings',()=>{
  const raw=Buffer.from('001a1c7f8ea1c6fccbdca1c0a1c1a1c2a1dda1f1a1f2a2cc8fa2af8fa2b7f5a1fefe8ff5a18ffefe62','hex');
  const expected='\0\x1a\x1c\x7f｡日本\\〜‖−¢£¬˘~\ue000\ue3ab\ue3ac\ue757b';
  for(const id of [12,91]){
    assert.equal(decodeMysqlText(raw,id),expected);
    assert.deepEqual(textValues(textRow(raw),[column(id)]),[expected]);
    assert.deepEqual(binaryValues(binaryRow(raw),[column(id)]),[expected]);
    for(const hex of ['80','ff','a1','a140','8e','8ea0','8ee0','8f','8fa2',
      '8fa240','8f8ea1','a2af','ada1','8ff3a1','f5a1ada18ff5a1']){
      const malformed=Buffer.from(hex,'hex');
      assert.throws(()=>decodeMysqlText(malformed,id),undefined,hex);
      assert.throws(()=>textValues(textRow(malformed),[column(id)]),{code:'PROTOCOL_ERROR'});
      assert.throws(()=>binaryValues(binaryRow(malformed),[column(id)]));
    }
  }
});

test('MySQL EUCJPMS keeps Windows punctuation, extension rows and private-use mappings',()=>{
  const raw=Buffer.from('001a1c7f8ea1a1c1ada18fa2c38ff3f38ff3fe8ff4a18ff4fef5a1fefe8ff5a18ffefe62','hex');
  const expected='\0\x1a\x1c\x7f｡～①￤ⅰⅡⅢ黑\ue000\ue3ab\ue3ac\ue757b';
  for(const id of [97,98]){
    assert.equal(decodeMysqlText(raw,id),expected);
    assert.deepEqual(textValues(textRow(raw),[column(id)]),[expected]);
    assert.deepEqual(binaryValues(binaryRow(raw),[column(id)]),[expected]);
    for(const hex of ['80','a1','adfc8ff3f2','a2af','8ea0','8ee0','8f','8ff3',
      '8ff3a1','8ff4a0','8ff4ff','8ff4a18e']){
      const malformed=Buffer.from(hex,'hex');
      assert.throws(()=>decodeMysqlText(malformed,id),undefined,hex);
      assert.throws(()=>textValues(textRow(malformed),[column(id)]),{code:'PROTOCOL_ERROR'});
      assert.throws(()=>binaryValues(binaryRow(malformed),[column(id)]));
    }
  }
  for(const id of [12,91])for(const hex of ['ada1','8ff3f3','8ff4a1'])
    assert.throws(()=>decodeMysqlText(Buffer.from(hex,'hex'),id));
});

test('planned utf8mb4 text decoding preserves boundaries and fatal validation',()=>{
  const cols=[column(45),column(255),column(45)];
  assert.equal(hasOnlyUtf8mb4TextColumns(cols),true);
  assert.equal(hasOnlyUtf8mb4TextColumns([column(33)]),false);
  assert.equal(hasOnlyUtf8mb4TextColumns([column(63)]),false);
  assert.equal(hasOnlyUtf8mb4TextColumns([column(45,T.LONG)]),false);
  for(const length of [0,1,3,4,5,63,64,65,251]){
    const value=Buffer.alloc(length,0x61);
    if(length>0)value[0]=0;
    const raw=Buffer.concat([textRow(value),Buffer.from([0xfb]),textRow(Buffer.from('\ufeff😀'))]);
    assert.deepEqual(textValues(raw,cols,true),textValues(raw,cols));
  }
  for(const bytes of [Buffer.from([0xff]),Buffer.from([0xc0,0x80]),Buffer.from([0xed,0xa0,0x80])]){
    const raw=Buffer.concat([textRow(bytes),Buffer.from([0xfb,0xfb])]);
    assert.throws(()=>textValues(raw,cols,true),error=>error.code==='PROTOCOL_ERROR');
  }
  for(const raw of [Buffer.from([4,0x61]),Buffer.from([0,0,0,0])])
    assert.throws(()=>textValues(raw,cols,true),error=>error.code==='PROTOCOL_ERROR');
});

test('planned mixed text preserves exact scalar widths, NULL and binary identity',()=>{
  const columns=[column(63,T.LONG),{...column(63,T.LONGLONG),unsigned:true},
    column(63,T.NEWDECIMAL),column(45),column(63,T.BLOB),column(63,T.YEAR)];
  const plan=planTextFields(columns);
  const packet=Buffer.concat([
    textRow(Buffer.from('-2147483648')),textRow(Buffer.from('18446744073709551615')),
    textRow(Buffer.from('9007199254740992.1250')),textRow(Buffer.from('\ufeff雪😀')),
    textRow(Buffer.from([0,255])),Buffer.from([0xfb])
  ]);
  const row=textValues(packet,columns,false,plan);
  assert.deepEqual(row,[-2147483648,18446744073709551615n,'9007199254740992.1250',
    '\ufeff雪😀',Buffer.from([0,255]),null]);
  assert.deepEqual(row,textValues(packet,columns));
  const start=packet.length-4;
  assert.equal(row[4].buffer,packet.buffer);
  assert.equal(row[4].byteOffset,packet.byteOffset+start+1);
});

test('planned integers preserve width, zero padding and strict field boundaries',()=>{
  const cases=[
    [T.TINY,false,'-128',-128,'128'],[T.TINY,true,'255',255,'256'],
    [T.SHORT,false,'32767',32767,'32768'],[T.INT24,false,'-8388608',-8388608,'-8388609'],
    [T.LONG,true,'4294967295',4294967295,'4294967296'],[T.YEAR,false,'1901',1901,'1900'],
    [T.LONGLONG,false,'-9223372036854775808',-9223372036854775808n,'-9223372036854775809'],
    [T.LONGLONG,true,'18446744073709551615',18446744073709551615n,'18446744073709551616']
  ];
  for(const [type,unsigned,valid,expected,overflow] of cases){
    const columns=[{...column(63,type),unsigned}];
    const plan=planTextFields(columns);
    assert.deepEqual(textValues(textRow(Buffer.from(valid)),columns,false,plan),[expected]);
    assert.deepEqual(textValues(textRow(Buffer.from('-'+'0'.repeat(250))),columns,false,plan),
      [type===T.LONGLONG?0n:0]);
    for(const invalid of [overflow,'','-','+1','1\n','1\u0000','1x','１']){
      const packet=textRow(Buffer.from(invalid));
      assert.throws(()=>textValues(packet,columns,false,plan),error=>error.code==='PROTOCOL_ERROR');
    }
    const two=[...columns,column(45)];
    const emptyBeforeMinusLength=Buffer.concat([Buffer.from([0,45]),Buffer.alloc(45,0x61)]);
    assert.throws(()=>textValues(emptyBeforeMinusLength,two,false,planTextFields(two)),
      error=>error.code==='PROTOCOL_ERROR');
  }
});
