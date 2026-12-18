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
  33,76,83,192,193,194,195,196,197,198,199,200,201,202,203,
  204,205,206,207,208,209,210,211,212,213,214,215,223
]);
const utf8mb4Ids=new Set([
  45,46,224,225,226,227,228,229,230,231,232,233,234,235,
  236,237,238,239,240,241,242,243,244,245,246,247,
  255,256,257,258,259,260,261,262,263,264,265,266,267,268,269,270,271,
  273,274,275,277,278,279,280,281,282,283,284,285,286,287,288,289,
  290,291,292,293,294,296,297,298,300,303,304,305,306,307,308,309,
  310,311,312,313,314,315,316,317,318,319,320,321,322,323
]);

type EucJapaneseCharset='ujis'|'eucjpms';

type CharsetName=
  'big5'|'sjis'|'cp932'|EucJapaneseCharset|'euckr'|'gb2312'|'gbk'|'gb18030'|
  'latin2'|'cp1250'|'cp1251'|'greek'|'latin5'|'hebrew'|'cp1256'|'latin7'|'cp1257'|
  'cp866'|'koi8r'|'koi8u'|'cp850'|'cp852'|'tis620'|
  'armscii8'|'dec8'|'geostd8'|'hp8'|'keybcs2'|'macce'|'macroman'|'swe7'|'ucs2'|'utf16'|'utf16le'|'utf32';

// Non-UTF-8 Unicode collations observed in MySQL INFORMATION_SCHEMA.
// Language-specific ordering leaves the byte encoding and scalar rules intact.
const nonUtf8UnicodeIds=[
  ['ucs2',[35,90,128,129,130,131,132,133,134,135,136,137,138,139,140,141,142,143,
    144,145,146,147,148,149,150,151,159]],
  ['utf16',[54,55,101,102,103,104,105,106,107,108,109,110,111,112,113,114,115,116,
    117,118,119,120,121,122,123,124]],
  ['utf16le',[56,62]],
  ['utf32',[60,61,160,161,162,163,164,165,166,167,168,169,170,171,172,173,174,175,
    176,177,178,179,180,181,182,183]]
] as const;

/** Explicit MySQL collation identifiers. */
const additionalRows:readonly (readonly [number,CharsetName])[]=[
    [1,'big5'],[84,'big5'],
    [13,'sjis'],[88,'sjis'],
    [95,'cp932'],[96,'cp932'],
    [12,'ujis'],[91,'ujis'],
    [97,'eucjpms'],[98,'eucjpms'],
    [19,'euckr'],[85,'euckr'],
    [24,'gb2312'],[86,'gb2312'],
    [28,'gbk'],[87,'gbk'],
    [248,'gb18030'],[249,'gb18030'],[250,'gb18030'],
    [2,'latin2'],[9,'latin2'],[21,'latin2'],[27,'latin2'],[77,'latin2'],
    [26,'cp1250'],[34,'cp1250'],[44,'cp1250'],[66,'cp1250'],[99,'cp1250'],
    [14,'cp1251'],[23,'cp1251'],[50,'cp1251'],[51,'cp1251'],[52,'cp1251'],
    [36,'cp866'],[68,'cp866'],[7,'koi8r'],[74,'koi8r'],[22,'koi8u'],[75,'koi8u'],
    [4,'cp850'],[80,'cp850'],[40,'cp852'],[81,'cp852'],[18,'tis620'],[89,'tis620'],
    [25,'greek'],[70,'greek'],
    [30,'latin5'],[78,'latin5'],
    [16,'hebrew'],[71,'hebrew'],
    [57,'cp1256'],[67,'cp1256'],
    [20,'latin7'],[41,'latin7'],[42,'latin7'],[79,'latin7'],
    [29,'cp1257'],[58,'cp1257'],[59,'cp1257'],
    [32,'armscii8'],[64,'armscii8'],
    [3,'dec8'],[69,'dec8'],
    [92,'geostd8'],[93,'geostd8'],
    [6,'hp8'],[72,'hp8'],
    [37,'keybcs2'],[73,'keybcs2'],
    [38,'macce'],[43,'macce'],
    [39,'macroman'],[53,'macroman'],
    [10,'swe7'],[82,'swe7'],
    ...nonUtf8UnicodeIds.flatMap(([charset,ids])=>ids.map(id=>[id,charset] as const))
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
  cp866:new TextDecoder('ibm866',{fatal:true}),
  koi8r:new TextDecoder('koi8-r',{fatal:true}),
  koi8u:new TextDecoder('koi8-u',{fatal:true}),
  greek:new TextDecoder('iso-8859-7',{fatal:true}),
  hebrew:new TextDecoder('iso-8859-8',{fatal:true}),
  cp1256:new TextDecoder('windows-1256',{fatal:true}),
  latin7:new TextDecoder('iso-8859-13',{fatal:true}),
  cp1257:new TextDecoder('windows-1257',{fatal:true})
};

// Fatal runtime decoding can still accept C1 controls or characters from a
// newer encoding revision that MySQL leaves unassigned.
const unassignedSingleBytes={
  cp1250:new Set([0x81,0x83,0x88,0x90,0x98]),
  cp1251:new Set([0x98]),
  cp1256:new Set([0x8a,0x8f,0x98,0x9a,0x9f,0xaa,0xc0,0xff]),
  cp1257:new Set([0x81,0x83,0x88,0x8a,0x8c,0x90,0x98,0x9a,0x9c,0x9f,0xa1,0xa5]),
  greek:new Set([0xa4,0xa5,0xaa,0xae,0xd2,0xff])
};

function decodeSingleByte(bytes:Buffer,name:keyof typeof unassignedSingleBytes):string{
  const unassigned=unassignedSingleBytes[name];
  for(const byte of bytes)if(unassigned.has(byte))
    throw Error('Unassigned byte in MySQL '+name+' column');
  return legacyDecoders[name].decode(bytes);
}

// MySQL and the runtime's Cyrillic code pages assign these bytes differently.
const cyrillicOverrides={
  cp866:new Map([[0x1a,'\x1a'],[0x1c,'\x1c'],[0x7f,'\x7f'],[0xfc,'ⁿ'],[0xfd,'²']]),
  koi8u:new Map([[0x95,'•'],[0xae,'╝'],[0xbe,'╬']])
};

function decodeCyrillic(bytes:Buffer,name:keyof typeof cyrillicOverrides):string{
  const decoder=legacyDecoders[name];
  const overrides=cyrillicOverrides[name];
  let start=0,result='';
  for(let i=0;i<bytes.length;i++){
    const replacement=overrides.get(bytes[i]);
    if(replacement===undefined)continue;
    result+=decoder.decode(bytes.subarray(start,i))+replacement;
    start=i+1;
  }
  return start===0?decoder.decode(bytes):result+decoder.decode(bytes.subarray(start));
}

// These encodings share ASCII below 0x80. High bytes are indexed from
// 0x80 using MySQL Unicode conversions. A question mark marks an
// unassigned high byte in the native conversion.
const singleByteHighChars={
  cp850:
    'ÇüéâäàåçêëèïîìÄÅ'+
    'ÉæÆôöòûùÿÖÜø£Ø×ƒ'+
    'áíóúñÑªº¿®¬½¼¡«»'+
    '░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐'+
    '└┴┬├─┼ãÃ╚╔╩╦╠═╬¤'+
    'ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀'+
    'ÓßÔÒõÕµþÞÚÛÙýÝ¯´'+
    '\xad±‗¾¶§÷¸°¨·¹³²■\u00a0',
  cp852:
    'ÇüéâäůćçłëŐőîŹÄĆ'+
    'ÉĹĺôöĽľŚśÖÜŤťŁ×č'+
    'áíóúĄąŽžĘę¬źČş«»'+
    '░▒▓│┤ÁÂĚŞ╣║╗╝Żż┐'+
    '└┴┬├─┼Ăă╚╔╩╦╠═╬¤'+
    'đĐĎËďŇÍÎě┘┌█▄ŢŮ▀'+
    'ÓßÔŃńňŠšŔÚŕŰýÝţ´'+
    '\xad˝˛ˇ˘§÷¸°¨˙űŘř■\u00a0',
  armscii8:
    '\x80\x81\x82\x83\x84\x85\x86\x87\x88\x89\x8a\x8b\x8c\x8d\x8e\x8f'+
    '\x90\x91\x92\x93\x94\x95\x96\x97\x98\x99\x9a\x9b\x9c\x9d\x9e\x9f'+
    '\u00a0❁§։)(»«—.՝,-՟…՜'+
    '՛՞ԱաԲբԳգԴդԵեԶզԷէ'+
    'ԸըԹթԺժԻիԼլԽխԾծԿկ'+
    'ՀհՁձՂղՃճՄմՅյՆնՇշ'+
    'ՈոՉչՊպՋջՌռՍսՎվՏտ'+
    "ՐրՑցՒւՓփՔքՕօՖֆ’'",
  dec8:
    '\x80\x81\x82\x83\x84\x85\x86\x87\x88\x89\x8a\x8b\x8c\x8d\x8e\x8f'+
    '\x90\x91\x92\x93\x94\x95\x96\x97\x98\x99\x9a\x9b\x9c\x9d\x9e\x9f'+
    '\u00a0¡¢£?¥?§¤©ª«????'+
    '°±²³?µ¶·?¹º»¼½?¿'+
    'ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏ'+
    '?ÑÒÓÔÕÖŒØÙÚÛÜŸ?ß'+
    'àáâãäåæçèéêëìíîï'+
    '?ñòóôõöœøùúûüÿ??',
  geostd8:
    '€?‚?„…†‡?‰?‹????'+
    '?‘’“”•–—???›????'+
    '\u00a0¡¢£¤¥¦§¨©ª«¬\xad®¯'+
    '°±²³´µ¶·¸¹º»¼½¾¿'+
    'აბგდევზჱთიკლმნჲო'+
    'პჟრსტჳუფქღყშჩცძწ'+
    'ჭხჴჯჰჵ??????????'+
    '?????????????№??',
  hp8:
    '\x80\x81\x82\x83\x84\x85\x86\x87\x88\x89\x8a\x8b\x8c\x8d\x8e\x8f'+
    '\x90\x91\x92\x93\x94\x95\x96\x97\x98\x99\x9a\x9b\x9c\x9d\x9e\x9f'+
    '\u00a0ÀÂÈÊËÎÏ´ˋˆ¨˜ÙÛ₤'+
    '¯Ýý°ÇçÑñ¡¿¤£¥§ƒ¢'+
    'âêôûáéóúàèòùäëöü'+
    'ÅîØÆåíøæÄìÖÜÉïßÔ'+
    'ÁÃãÐðÍÌÓÒÕõŠšÚŸÿ'+
    'Þþ·µ¶¾—¼½ªº«■»±?',
  keybcs2:
    'ČüéďäĎŤčěĚĹÍľĺÄÁ'+
    'ÉžŽôöÓůÚýÖÜŠĽÝŘť'+
    'áíóúňŇŮÔšřŕŔ¼¡«»'+
    '░▒▓│┤╡╢╖╕╣║╗╝╜╛┐'+
    '└┴┬├─┼╞╟╚╔╩╦╠═╬╧'+
    '╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀'+
    'αßΓπΣσµτΦΘΩδ∞φε∩'+
    '≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0',
  macce:
    'ÄĀāÉĄÖÜáąČäčĆćéŹ'+
    'źĎíďĒēĖóėôöõúĚěü'+
    '†°Ę£§•¶ß®©™ę¨≠ģĮ'+
    'įĪ≤≥īĶ∂∑łĻļĽľĹĺŅ'+
    'ņŃ¬√ńŇ∆«»…\u00a0ňŐÕőŌ'+
    '–—“”‘’÷◊ōŔŕŘ‹›řŖ'+
    'ŗŠ‚„šŚśÁŤťÍŽžŪÓÔ'+
    'ūŮÚůŰűŲųÝýķŻŁżĢˇ',
  macroman:
    'ÄÅÇÉÑÖÜáàâäãåçéè'+
    'êëíìîïñóòôöõúùûü'+
    '†°¢£§•¶ß®©™´¨≠ÆØ'+
    '∞±≤≥¥µ∂∑∏π∫ªºΩæø'+
    '¿¡¬√ƒ≈∆«»…\u00a0ÀÃÕŒœ'+
    '–—“”‘’÷◊ÿŸ⁄€‹›ﬁﬂ'+
    '‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔ'+
    '\uf8ffÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ',
  // MySQL retains C1 controls and maps the nine holes to U+FFFD.
  tis620:Array.from({length:128},(_,offset)=>{
    const byte=0x80+offset;
    if(byte<0xa0)return String.fromCharCode(byte);
    if((byte>=0xa1&&byte<=0xda)||(byte>=0xdf&&byte<=0xfb))
      return String.fromCharCode(byte+0x0d60);
    return '\uFFFD';
  }).join('')
};

function decodeSingleByteTable(bytes:Buffer,charset:keyof typeof singleByteHighChars):string{
  const high=singleByteHighChars[charset];
  return bytes.toString('latin1').replace(/[\x80-\xff]/g,ch=>{
    const value=high[ch.charCodeAt(0)-0x80];
    if(value==='?')throw Error('Unassigned byte in MySQL '+charset+' column');
    return value;
  });
}

function decodeSwe7(bytes:Buffer):string{
  // Swedish ISO 646 replaces ten ASCII positions and leaves 0x7f unassigned.
  const positions='@[\\]^`{|}~';
  const letters='ÉÄÖÅÜéäöåü';
  return ascii(bytes).replace(/[@\x5b-\x5e\x60\x7b-\x7f]/g,ch=>{
    if(ch==='\x7f')throw Error('Unassigned byte in MySQL swe7 column');
    return letters[positions.indexOf(ch)];
  });
}

const sjisOverrides=new Map<number,string>([
  [0x815f,'\\'],[0x8160,'〜'],[0x8161,'‖'],[0x817c,'−'],
  [0x8191,'¢'],[0x8192,'£'],[0x81ca,'¬']
]);
const gb2312Overrides=new Map<number,string>([[0xa1a4,'・'],[0xa1aa,'―']]);

// MySQL's GB18030 repertoire predates the runtime's newer double-byte updates.
const gb18030Overrides=new Map<number,number>([
  [0xa3a0,0xe5e5],[0xa6d9,0xe78d],[0xa6da,0xe78e],[0xa6db,0xe78f],
  [0xa6dc,0xe790],[0xa6dd,0xe791],[0xa6de,0xe792],[0xa6df,0xe793],
  [0xa6ec,0xe794],[0xa6ed,0xe795],[0xa6f3,0xe796],[0xfe59,0xe81e],
  [0xfe61,0xe826],[0xfe66,0xe82b],[0xfe67,0xe82c],[0xfe6d,0xe832],
  [0xfe7e,0xe843],[0xfe90,0xe854],[0xfea0,0xe864]
]);

const euckrOverrides=new Map<number,number>([[0xa2e6,0x20ac],[0xa2e7,0x00ae]]);

const big5Punctuation=new Map<number,number>([
  [0xa145,0x2022],[0xa14e,0xff64],[0xa15a,0xfffd],[0xa1c2,0x203e],
  [0xa1c3,0xfffd],[0xa1c5,0xfffd],[0xa1e3,0x223c],[0xa1f2,0x2641],
  [0xa1f3,0x2609],[0xa1fe,0xfffd],[0xa240,0xfffd],[0xa241,0xff0f],
  [0xa242,0xff3c],[0xa244,0x00a5],[0xa246,0x00a2],[0xa247,0x00a3],
  [0xa2cc,0xfffd],[0xa2ce,0xfffd]
]);
// MySQL Big5's Japanese, Cyrillic and circled-number extensions are
// contiguous blocks. Preserve Unicode U+FFFD where MySQL explicitly maps it.
const big5Extensions=[
  [0xc6a1,0xc6a1,0x30fe],[0xc6a2,0xc6a3,0x309d],[0xc6a4,0xc6a4,0x3005],
  [0xc6a5,0xc6f7,0x3041],[0xc6f8,0xc6fe,0x30a1],[0xc740,0xc77e,0x30a8],
  [0xc7a1,0xc7b0,0x30e7],[0xc7b1,0xc7b2,0x0414],[0xc7b3,0xc7b3,0x0401],
  [0xc7b4,0xc7ba,0x0416],[0xc7bb,0xc7cd,0x0423],[0xc7ce,0xc7ce,0x0451],
  [0xc7cf,0xc7e8,0x0436],[0xc7e9,0xc7f2,0x2460],[0xc7f3,0xc7fc,0x2474]
] as const;

type LegacyPairCharset='sjis'|'cp932'|'gb2312'|'gbk'|'gb18030'|'euckr'|'big5';
// The closest runtime encodings accept extensions or private-use pairs
// absent from the corresponding MySQL repertoire. Group those ranges by
// lead byte so ASCII and other leads take the usual fast path.
const legacyAliasExtensions:Readonly<Partial<Record<LegacyPairCharset,
  Readonly<Partial<Record<number,readonly (readonly [number,number])[]>>>>>>={
  sjis:{
    0x87:[[0x40,0x5d],[0x5f,0x75],[0x7e,0x7e],[0x80,0x9c]],
    0xed:[[0x40,0x7e],[0x80,0xfc]],
    0xee:[[0x40,0x7e],[0x80,0xec],[0xef,0xfc]]
  },
  gb2312:{
    0xa2:[[0xa1,0xb0],[0xe3,0xe4],[0xef,0xf0],[0xfd,0xfe]],
    0xa4:[[0xf4,0xfe]],
    0xa5:[[0xf7,0xfe]],
    0xa6:[[0xb9,0xc0],[0xd9,0xfe]],
    0xa7:[[0xc2,0xd0],[0xf2,0xfe]],
    0xa8:[[0xbb,0xc4],[0xea,0xfe]],
    0xa9:[[0xa1,0xa3],[0xf0,0xfe]],
    0xaa:[[0xa1,0xfe]],
    0xab:[[0xa1,0xfe]],
    0xac:[[0xa1,0xfe]],
    0xad:[[0xa1,0xfe]],
    0xae:[[0xa1,0xfe]],
    0xaf:[[0xa1,0xfe]],
    0xd7:[[0xfa,0xfe]]
  },
  gbk:{
    0xa1:[[0x40,0x7e],[0x80,0xa0]],
    0xa2:[[0x40,0x7e],[0x80,0xa0],[0xab,0xb0],[0xe3,0xe4],[0xef,0xf0],[0xfd,0xfe]],
    0xa3:[[0x40,0x7e],[0x80,0xa0]],
    0xa4:[[0x40,0x7e],[0x80,0xa0],[0xf4,0xfe]],
    0xa5:[[0x40,0x7e],[0x80,0xa0],[0xf7,0xfe]],
    0xa6:[[0x40,0x7e],[0x80,0xa0],[0xb9,0xc0],[0xd9,0xdf],[0xec,0xed],[0xf3,0xf3],[0xf6,0xfe]],
    0xa7:[[0x40,0x7e],[0x80,0xa0],[0xc2,0xd0],[0xf2,0xfe]],
    0xa8:[[0x96,0xa0],[0xbc,0xbc],[0xbf,0xbf],[0xc1,0xc4],[0xea,0xfe]],
    0xa9:[[0x58,0x58],[0x5b,0x5b],[0x5d,0x5f],[0x89,0x95],[0x97,0xa3],[0xf0,0xfe]],
    0xaa:[[0xa1,0xfe]],
    0xab:[[0xa1,0xfe]],
    0xac:[[0xa1,0xfe]],
    0xad:[[0xa1,0xfe]],
    0xae:[[0xa1,0xfe]],
    0xaf:[[0xa1,0xfe]],
    0xd7:[[0xfa,0xfe]],
    0xf8:[[0xa1,0xfe]],
    0xf9:[[0xa1,0xfe]],
    0xfa:[[0xa1,0xfe]],
    0xfb:[[0xa1,0xfe]],
    0xfc:[[0xa1,0xfe]],
    0xfd:[[0xa1,0xfe]],
    0xfe:[[0x50,0x7e],[0x80,0xfe]]
  },
  big5:{
    0xa3:[[0xe1,0xe1]],
    0xc7:[[0xfd,0xfe]],
    0xc8:[[0x40,0x7e],[0xa1,0xfe]],
    0xf9:[[0xdd,0xfe]]
  },
  euckr:{
    0xc9:[[0xa1,0xfe]],
    0xfe:[[0xa1,0xfe]]
  }
};


const rejectPair=0xffff;

function legacyPairActions(name:LegacyPairCharset):Uint16Array{
  // Zero delegates a well-formed pair to the strict runtime decoder.
  // Other entries reject it or supply the MySQL-specific Unicode scalar.
  const actions=new Uint16Array(65536);
  if(name==='big5'||name==='euckr'||name==='gb2312'){
    for(let lead=0x81;lead<=0xfe;lead++){
      const lastLead=name==='big5'?0xf9:name==='gb2312'?0xf7:0xfe;
      for(let trail=0;trail<=0xff;trail++){
        const standard=trail>=0xa1&&trail<=0xfe;
        const big5Low=name==='big5'&&trail>=0x40&&trail<=0x7e;
        if(lead<0xa1||lead>lastLead||(!standard&&!big5Low))
          actions[(lead<<8)|trail]=rejectPair;
      }
    }
  }
  for(const [lead,ranges] of Object.entries(legacyAliasExtensions[name]??{}))
    for(const [start,end] of ranges??[])
      actions.fill(rejectPair,(Number(lead)<<8)|start,((Number(lead)<<8)|end)+1);
  const overrides=name==='sjis'?sjisOverrides:name==='gb2312'?gb2312Overrides:
    name==='gb18030'?gb18030Overrides:name==='euckr'?euckrOverrides:
    name==='big5'?big5Punctuation:undefined;
  for(const [pair,value] of overrides??[])
    actions[pair]=typeof value==='number'?value:value.charCodeAt(0);
  if(name==='big5')
    for(const [start,end,scalar] of big5Extensions)
      for(let pair=start;pair<=end;pair++)actions[pair]=scalar+pair-start;
  return actions;
}

const pairActions:Partial<Record<LegacyPairCharset,Uint16Array>>={};

function decodeLegacyPairs(bytes:Buffer,name:LegacyPairCharset):string{
  const decoder=legacyDecoders[name];
  const actions=pairActions[name]??=legacyPairActions(name);
  const japanese=name==='sjis'||name==='cp932';
  const gb18030=name==='gb18030';
  const strictDoubleByte=name==='gb2312'||name==='big5'||name==='euckr';
  const rejectSingle80=name==='gbk'||gb18030||strictDoubleByte;
  let from=0,output='';
  for(let i=0;i<bytes.length;i++){
    const lead=bytes[i];
    if(lead<0x80){
      if(japanese&&(lead===0x1a||lead===0x1c||lead===0x7f)){
        // ICU swaps these ASCII controls in its Japanese codec.
        output+=decoder.decode(bytes.subarray(from,i))+String.fromCharCode(lead);
        from=i+1;
      }
      continue;
    }
    if((lead===0x80&&rejectSingle80)||(lead===0xff&&strictDoubleByte))
      throw Error('Invalid MySQL '+name+' single byte');
    if(name==='sjis'&&lead>=0xf0)
      throw Error('Invalid MySQL SJIS byte outside the JIS repertoire');
    if(japanese?lead===0x80||(lead>=0xa0&&lead<0xe0)||lead>0xfc:lead===0x80||lead===0xff)
      continue;
    if(i+1===bytes.length)throw Error('Incomplete MySQL '+name+' byte pair');
    const trail=bytes[i+1];
    if(gb18030&&trail>=0x30&&trail<=0x39){
      i+=3;
      continue;
    }
    const action=actions[(lead<<8)|trail];
    if(action===rejectPair)throw Error('Invalid MySQL '+name+' byte pair');
    if(action!==0){
      output+=decoder.decode(bytes.subarray(from,i))+String.fromCharCode(action);
      from=i+2;
    }
    i++;
  }
  return from===0?decoder.decode(bytes):output+decoder.decode(bytes.subarray(from));
}

const eucJapaneseDecoder=new TextDecoder('euc-jp',{fatal:true});
const ujisOverrides:ReadonlyMap<number,number>=new Map([
  [0xa1c0,0x005c],[0xa1c1,0x301c],[0xa1c2,0x2016],[0xa1dd,0x2212],
  [0xa1f1,0x00a2],[0xa1f2,0x00a3],[0xa2cc,0x00ac],[0x8fa2b7,0x007e]
]);

// MySQL places these IBM extensions at 8F F3 F3–FE and 8F F4 A1–FE.
const eucjpmsIbmRowF3=[
  0x2170,0x2171,0x2172,0x2173,0x2174,0x2175,0x2176,0x2177,
  0x2178,0x2179,0x2160,0x2161
] as const;
const eucjpmsIbmRowF4=[
  0x2162,0x2163,0x2164,0x2165,0x2166,0x2167,0x2168,0x2169,
  0xff07,0xff02,0x3231,0x2116,0x2121,0x70bb,0x4efc,0x50f4,
  0x51ec,0x5307,0x5324,0xfa0e,0x548a,0x5759,0xfa0f,0xfa10,
  0x589e,0x5bec,0x5cf5,0x5d53,0xfa11,0x5fb7,0x6085,0x6120,
  0x654e,0x663b,0x6665,0xfa12,0xf929,0x6801,0xfa13,0xfa14,
  0x6a6b,0x6ae2,0x6df8,0x6df2,0x7028,0xfa15,0xfa16,0x7501,
  0x7682,0x769e,0xfa17,0x7930,0xfa18,0xfa19,0xfa1a,0xfa1b,
  0x7ae7,0xfa1c,0xfa1d,0x7da0,0x7dd6,0xfa1e,0x8362,0xfa1f,
  0x85b0,0xfa20,0xfa21,0x8807,0xfa22,0x8b7f,0x8cf4,0x8d76,
  0xfa23,0xfa24,0xfa25,0x90de,0xfa26,0x9115,0xfa27,0xfa28,
  0x9592,0xf9dc,0xfa29,0x973b,0x974d,0x9751,0xfa2a,0xfa2b,
  0xfa2c,0x999e,0x9ad9,0x9b72,0xfa2d,0x9ed1
] as const;

function isEucJapanesePlaneByte(byte:number):boolean{
  return byte>=0xa1&&byte<=0xfe;
}

function eucJapaneseOverride(
  charset:EucJapaneseCharset,supplementary:boolean,row:number,cell:number
):number|undefined{
  // Both MySQL variants map two ten-row private-use blocks from U+E000.
  if(row>=0xf5)return (supplementary?0xe3ac:0xe000)+(row-0xf5)*94+cell-0xa1;
  if(charset==='ujis'){
    if(row===(supplementary?0xf3:0xad))throw Error('Unassigned MySQL UJIS row');
    return ujisOverrides.get((supplementary?0x8f0000:0)|(row<<8)|cell);
  }
  // The runtime decoder already implements the Windows punctuation and NEC row.
  if(!supplementary)return undefined;
  if(row===0xf3){
    if(cell<0xf3)throw Error('Unassigned MySQL EUCJPMS byte sequence');
    return eucjpmsIbmRowF3[cell-0xf3];
  }
  if(row===0xf4)return eucjpmsIbmRowF4[cell-0xa1];
  if(row===0xa2&&cell===0xc3)return 0xffe4;
  return undefined;
}

/** Decode EUC-JP with the declared MySQL repertoire. */
function decodeEucJapanese(bytes:Buffer,charset:EucJapaneseCharset):string{
  let from=0,output='';
  for(let i=0;i<bytes.length;){
    const start=i;
    const first=bytes[i++];
    if(first<0x80)continue;

    const lead=bytes[i++];
    if(first===0x8e){
      if(!(lead>=0xa1&&lead<=0xdf))
        throw Error('Invalid MySQL '+charset.toUpperCase()+' half-width kana');
      continue;
    }

    const supplementary=first===0x8f;
    const row=supplementary?lead:first;
    const cell=supplementary?bytes[i++]:lead;
    if(!isEucJapanesePlaneByte(row)||!isEucJapanesePlaneByte(cell))
      throw Error('Invalid MySQL '+charset.toUpperCase()+' byte sequence');
    const scalar=eucJapaneseOverride(charset,supplementary,row,cell);
    if(scalar!==undefined){
      if(start>from)output+=eucJapaneseDecoder.decode(bytes.subarray(from,start));
      output+=String.fromCharCode(scalar);
      from=i;
    }
  }
  return from===0?eucJapaneseDecoder.decode(bytes):output+eucJapaneseDecoder.decode(bytes.subarray(from));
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

export function isUtf8mb4Collation(collation:number):boolean {
  return utf8mb4Ids.has(collation);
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
    case 'ujis':case 'eucjpms':return decodeEucJapanese(bytes,name);
    case 'sjis':case 'cp932':case 'gb2312':case 'gbk':case 'gb18030':case 'euckr':case 'big5':return decodeLegacyPairs(bytes,name);
    case 'latin5':{
      // The WHATWG label aliases Windows-1254. MySQL uses ISO-8859-9,
      // whose C1 bytes retain their Unicode control code points.
      const source='ÐÝÞðýþ';
      const translated='ĞİŞğış';
      return bytes.toString('latin1').replace(/[ÐÝÞðýþ]/g,ch=>translated[source.indexOf(ch)]);
    }
    case 'greek':
      // MySQL's Greek repertoire uses modifier letters for these bytes.
      return decodeSingleByte(bytes,name).replace(/[‘’]/g,ch=>ch==='‘'?'ʽ':'ʼ');
    case 'cp1250':case 'cp1251':case 'cp1256':case 'cp1257':
      return decodeSingleByte(bytes,name);
    case 'hebrew':
      return legacyDecoders.hebrew.decode(bytes).replace(/¯/g,'‾');
    case 'cp866':case 'koi8u':return decodeCyrillic(bytes,name);
    case 'cp850':case 'cp852':case 'tis620':
    case 'armscii8':case 'dec8':case 'geostd8':case 'hp8':
    case 'keybcs2':case 'macce':case 'macroman':
      return decodeSingleByteTable(bytes,name);
    case 'swe7':return decodeSwe7(bytes);
    default:return legacyDecoders[name].decode(bytes);
  }
}
