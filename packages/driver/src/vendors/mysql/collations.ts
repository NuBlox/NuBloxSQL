/**
 * Strict decoding of MySQL Classic ColumnDefinition41 collation IDs.
 *
 * Only explicitly mapped IDs are accepted. Never guess an encoding based on
 * a nearby numeric ID, server language, connection address, or replacement
 * characters: a wrong guess changes SQL data silently.
 *
 * ID -> character-set mappings are exercised against the real server's
 * INFORMATION_SCHEMA.COLLATIONS in mysql-collations-live.test.mjs.
 */
// A database cell is not a file: leading U+FEFF is stored data, not a BOM to strip.
const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
// MySQL latin1 is CP1252 with five otherwise undefined bytes mapped
// to their own C1 control codepoints (MySQL reference manual, West
// European Character Sets). Do not use runtime TextDecoder here:
// Node.js #56219 can decode Windows-1252 as ISO-8859-1.
const latin1C1=[
  0x20ac,0x0081,0x201a,0x0192,0x201e,0x2026,0x2020,0x2021,
  0x02c6,0x2030,0x0160,0x2039,0x0152,0x008d,0x017d,0x008f,
  0x0090,0x2018,0x2019,0x201c,0x201d,0x2022,0x2013,0x2014,
  0x02dc,0x2122,0x0161,0x203a,0x0153,0x009d,0x017e,0x0178
] as const;

function decodeLatin1(bytes:Buffer):string{
  // Buffer's latin1 is a byte-to-code-unit identity conversion, unlike
  // TextDecoder's label aliases. Remap only the CP1252 exception range.
  // No large argument spread, intermediate byte copy or lossy fallback.
  return bytes.toString('latin1').replace(/[\x80-\x9f]/g,
    ch=>String.fromCharCode(latin1C1[ch.charCodeAt(0)-0x80]));
}

// Selected documented MySQL Unicode collation IDs. Keep the reserved
// gaps in the 0900 series explicit; never infer charset from proximity.
// https://dev.mysql.com/doc/refman/8.4/en/charset-mysql.html
const utf8mb3Ids=new Set([
  33,83,192,193,194,195,196,197,198,199,200,201,202,203,
  204,205,206,207,208,209,210,211,212,213,214,215
]);
const utf8mb4Ids=new Set([
  45,46,224,225,226,227,228,229,230,231,232,233,234,235,
  236,237,238,239,240,241,242,243,244,245,246,247,
  255,256,257,258,259,260,261,262,263,264,265,266,267,268,269,270,271,
  273,274,275,277,278,279,280,281,282,283,284,285,286,287,288,289,
  290,291,292,293,294,296,297,298,300,303,304,305,306,307,308,309
]);

type CharsetName=
  'big5'|'sjis'|'cp932'|'euckr'|'gb2312'|'gbk'|'gb18030'|
  'latin2'|'cp1250'|'cp1251'|'greek'|'latin5'|'hebrew'|'cp1256'|
  'ucs2'|'utf16'|'utf16le'|'utf32';

/** Selected MySQL 8.4/9.x collation identifiers, not ordinal ranges. */
const additionalRows:readonly (readonly [number,CharsetName])[]=[
    [1,'big5'],[84,'big5'],
    [13,'sjis'],[88,'sjis'],
    [95,'cp932'],[96,'cp932'],
    [19,'euckr'],[85,'euckr'],
    [24,'gb2312'],[86,'gb2312'],
    [28,'gbk'],[87,'gbk'],
    [248,'gb18030'],[249,'gb18030'],[250,'gb18030'],
    [2,'latin2'],[9,'latin2'],[21,'latin2'],[27,'latin2'],[77,'latin2'],
    [26,'cp1250'],[34,'cp1250'],[66,'cp1250'],
    [14,'cp1251'],[23,'cp1251'],[50,'cp1251'],[51,'cp1251'],[52,'cp1251'],
    [25,'greek'],[70,'greek'],
    [30,'latin5'],[78,'latin5'],
    [16,'hebrew'],[71,'hebrew'],
    [57,'cp1256'],[67,'cp1256'],
    [35,'ucs2'],[90,'ucs2'],
    [54,'utf16'],[55,'utf16'],
    [56,'utf16le'],[62,'utf16le'],
    [60,'utf32'],[61,'utf32']
  ];
export const ADDITIONAL_MYSQL_COLLATIONS:
  readonly (readonly [number,CharsetName])[]=
  Object.freeze(additionalRows.map(pair=>Object.freeze(pair)));

const additional=new Map<number,CharsetName>(ADDITIONAL_MYSQL_COLLATIONS);
const legacyDecoders:Readonly<Record<string,TextDecoder>>={
  big5:new TextDecoder('big5',{fatal:true}),
  sjis:new TextDecoder('shift_jis',{fatal:true}),
  cp932:new TextDecoder('shift_jis',{fatal:true}),
  euckr:new TextDecoder('euc-kr',{fatal:true}),
  gb2312:new TextDecoder('gbk',{fatal:true}),
  gbk:new TextDecoder('gbk',{fatal:true}),
  gb18030:new TextDecoder('gb18030',{fatal:true}),
  latin2:new TextDecoder('iso-8859-2',{fatal:true}),
  cp1250:new TextDecoder('windows-1250',{fatal:true}),
  cp1251:new TextDecoder('windows-1251',{fatal:true}),
  greek:new TextDecoder('iso-8859-7',{fatal:true}),
  hebrew:new TextDecoder('iso-8859-8',{fatal:true}),
  cp1256:new TextDecoder('windows-1256',{fatal:true})
};

const sjisOverrides=new Map<number,string>([
  [0x815f,'\\'],[0x8160,'〜'],[0x8161,'‖'],[0x817c,'−'],
  [0x8191,'¢'],[0x8192,'£'],[0x81ca,'¬']
]);
const gb2312Overrides=new Map<number,string>([[0xa1a4,'・'],[0xa1aa,'―']]);

function decodeLegacyPairs(bytes:Buffer,name:'sjis'|'gb2312'):string{
  const decoder=legacyDecoders[name];
  const overrides=name==='sjis'?sjisOverrides:gb2312Overrides;
  let from=0, output='';
  for(let i=0;i<bytes.length;i++){
    const lead=bytes[i];
    if(name==='sjis'&&lead>=0xf0)
      throw Error('Invalid MySQL SJIS byte outside the JIS repertoire');
    const pair=name==='sjis'?(lead>=0x81&&lead<=0x9f)||(lead>=0xe0&&lead<=0xef):
      lead>=0x81&&lead<=0xfe;
    if(!pair||i+1>=bytes.length)continue;
    const mapped=overrides.get((lead<<8)|bytes[i+1]);
    if(mapped!==undefined){
      output+=decoder.decode(bytes.subarray(from,i))+mapped;
      from=i+2;
    }
    i++;
  }
  return from===0?decoder.decode(bytes):output+decoder.decode(bytes.subarray(from));
}

/** The mysql server transmits UCS-2 and UTF-16 in big-endian byte order. */
function decodeUtf16(bytes:Buffer,little:boolean,ucs2:boolean):string{
  if(bytes.length%2!==0)throw Error('Malformed MySQL UTF-16 code unit length');
  let value='';
  for(let pos=0;pos<bytes.length;pos+=2){
    const current=little?bytes.readUInt16LE(pos):bytes.readUInt16BE(pos);
    if(current>=0xd800&&current<=0xdbff){
      if(ucs2||pos+3>=bytes.length)
        throw Error('Unpaired MySQL UTF-16 high surrogate');
      const next=little?bytes.readUInt16LE(pos+2):bytes.readUInt16BE(pos+2);
      if(next<0xdc00||next>0xdfff)
        throw Error('Invalid MySQL UTF-16 surrogate pair');
      value+=String.fromCodePoint(
        0x10000+((current-0xd800)<<10)+(next-0xdc00));
      pos+=2;
    }else{
      if(current>=0xdc00&&current<=0xdfff)
        throw Error('Unpaired MySQL UTF-16 low surrogate');
      value+=String.fromCharCode(current);
    }
  }
  return value;
}

/** Validate every Unicode scalar before exposing UTF-32 text to callers. */
function decodeUtf32(bytes:Buffer):string{
  if(bytes.length%4!==0)throw Error('Malformed MySQL UTF-32 code unit length');
  let value='';
  for(let pos=0;pos<bytes.length;pos+=4){
    const cp=bytes.readUInt32BE(pos);
    if(cp>0x10ffff||(cp>=0xd800&&cp<=0xdfff))
      throw Error('Invalid MySQL UTF-32 Unicode scalar');
    value+=String.fromCodePoint(cp);
  }
  return value;
}

function ascii(bytes:Buffer):string{
  for(const byte of bytes)if(byte>0x7f)
    throw Error('Non-ASCII byte in MySQL ASCII column');
  return bytes.toString('ascii');
}

/** Decode one textual value or throw. Binary (63) stays a Buffer upstream. */
export function decodeMysqlText(bytes:Buffer,collation:number):string{
  if(utf8mb3Ids.has(collation)){
    // UTF8MB3 accepts BMP scalars only. A valid four-byte UTF-8
    // sequence is nevertheless outside this declared character set.
    // Fatal decoding below still validates overlong and surrogate forms.
    for(const byte of bytes)if(byte>=0xf0)
      throw Error('Supplementary Unicode scalar in MySQL utf8mb3 column');
    return utf8.decode(bytes);
  }
  if(utf8mb4Ids.has(collation))return utf8.decode(bytes);
  // MySQL's latin1 is Windows codepage 1252, not ISO-8859-1.
  if(collation===5||collation===8||collation===15||collation===31||
     collation===47||collation===48||collation===49||collation===94)
    return decodeLatin1(bytes);
  if(collation===11||collation===65)return ascii(bytes);

  const name=additional.get(collation);
  if(name===undefined)
    throw Error('Unsupported MySQL result character-set collation '+collation);
  switch(name){
    case 'ucs2':return decodeUtf16(bytes,false,true);
    case 'utf16':return decodeUtf16(bytes,false,false);
    case 'utf16le':return decodeUtf16(bytes,true,false);
    case 'utf32':return decodeUtf32(bytes);
    case 'sjis':case 'gb2312':return decodeLegacyPairs(bytes,name);
    case 'latin5':{
      // The WHATWG label aliases Windows-1254. MySQL uses ISO-8859-9,
      // whose C1 bytes retain their Unicode control code points.
      const source='ÐÝÞðýþ';
      const translated='ĞİŞğış';
      return bytes.toString('latin1').replace(/[ÐÝÞðýþ]/g,ch=>translated[source.indexOf(ch)]);
    }
    case 'greek':
      // MySQL's Greek repertoire uses modifier letters for these bytes.
      return legacyDecoders.greek.decode(bytes).replace(/[‘’]/g,ch=>ch==='‘'?'ʽ':'ʼ');
    case 'hebrew':
      return legacyDecoders.hebrew.decode(bytes).replace(/¯/g,'‾');
    default:return legacyDecoders[name].decode(bytes);
  }
}
