import {fail} from '../../core/errors.js';
import {MAX_PACKET_BYTES} from '../../core/resources.js';

interface MysqlLongDataSource {
  readonly byteLength: number;
  readonly source: (signal: AbortSignal) => AsyncIterable<Uint8Array>;
  readonly encoding: 'binary'|'utf8';
}

const sources = new WeakMap<object,MysqlLongDataSource>();

/** Native prepared-statement BLOB or UTF-8 text chunks of a declared total byte length. */
export class MysqlLongData {
  declare private readonly longDataBrand: void;

  constructor(byteLength:number, source:(signal:AbortSignal)=>AsyncIterable<Uint8Array>,
    encoding:'binary'|'utf8'='binary') {
    if (!Number.isSafeInteger(byteLength) || byteLength < 1 ||
        byteLength > MAX_PACKET_BYTES || typeof source !== 'function')
      throw fail('INVALID_INPUT','Invalid MySQL long-data source or byte length');
    if(encoding!=='binary' && encoding!=='utf8')
      throw fail('INVALID_INPUT','Invalid MySQL long-data encoding');
    sources.set(this,{byteLength,source,encoding});
    Object.freeze(this);
  }
}

export function boundMysqlLongData(value:unknown):MysqlLongDataSource|undefined {
  return typeof value==='object' && value!==null ? sources.get(value) : undefined;
}

/** A missing chunk finalizes the pending UTF-8 sequence at end of stream. */
export function validateMysqlLongText(decoder:TextDecoder,chunk?:Uint8Array):void {
  try{decoder.decode(chunk,{stream:chunk!==undefined});}
  catch{throw fail('INVALID_INPUT','Invalid UTF-8 in MySQL long-data source');}
}
