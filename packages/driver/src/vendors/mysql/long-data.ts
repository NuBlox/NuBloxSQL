import {fail} from '../../core/errors.js';
import {MAX_PACKET_BYTES} from '../../core/resources.js';

interface MysqlLongDataSource {
  readonly byteLength: number;
  readonly source: (signal: AbortSignal) => AsyncIterable<Uint8Array>;
}

const sources = new WeakMap<object,MysqlLongDataSource>();

/** Native prepared-statement BLOB chunks of a declared total byte length. */
export class MysqlLongData {
  declare private readonly longDataBrand: void;

  constructor(byteLength:number, source:(signal:AbortSignal)=>AsyncIterable<Uint8Array>) {
    if (!Number.isSafeInteger(byteLength) || byteLength < 1 ||
        byteLength > MAX_PACKET_BYTES || typeof source !== 'function')
      throw fail('INVALID_INPUT','Invalid MySQL long-data source or byte length');
    sources.set(this,{byteLength,source});
    Object.freeze(this);
  }
}

export function boundMysqlLongData(value:unknown):MysqlLongDataSource|undefined {
  return typeof value==='object' && value!==null ? sources.get(value) : undefined;
}
