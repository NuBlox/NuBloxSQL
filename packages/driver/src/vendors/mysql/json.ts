import {fail} from '../../core/errors.js';
import {LIMIT,wellFormedUtf16} from './protocol/primitives.js';

const documents=new WeakMap<object,string>();

/** Serialized JSON for a native MySQL prepared parameter. MySQL parses the document. */
export class MysqlJson {
  declare private readonly jsonBrand:void;

  constructor(text:string) {
    if(typeof text!=='string'||text.length===0||text.length>LIMIT||!wellFormedUtf16(text))
      throw fail('INVALID_INPUT','Invalid MySQL JSON document text');
    documents.set(this,text);
    Object.freeze(this);
  }

  get text():string {
    const text=documents.get(this);
    if(text===undefined)throw fail('INVALID_INPUT','Invalid MySQL JSON value');
    return text;
  }
}

/** Read the original document without invoking caller-defined getters. */
export function boundMysqlJsonText(value:unknown):string|undefined {
  return typeof value==='object'&&value!==null?documents.get(value):undefined;
}
