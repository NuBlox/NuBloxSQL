import {fail} from '../../core/errors.js';

const decimalText = new WeakMap<object, string>();

/** Exact fixed-point MySQL bind value backed by validated decimal text. */
export class MysqlDecimal {
  declare private readonly decimalBrand: void;

  constructor(text: string) {
    // Reject overlong input before scanning it. The sign and point use at
    // most two positions beyond MySQL's 65-digit precision.
    if (typeof text !== 'string' || text.length > 67 ||
        /[^0-9.\-]/.test(text) || !/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(text))
      throw fail('INVALID_INPUT', 'Invalid MySQL decimal syntax');

    const point = text.indexOf('.');
    const scale = point === -1 ? 0 : text.length - point - 1;
    const precision = text.length - Number(text[0] === '-') - Number(point !== -1);
    if (precision > 65 || scale > 30)
      throw fail('INVALID_INPUT', 'MySQL decimal exceeds precision or scale limits');
    decimalText.set(this, text);
    Object.freeze(this);
  }

  get text(): string {
    const text = decimalText.get(this);
    if (text === undefined) throw fail('INVALID_INPUT', 'Invalid MySQL decimal value');
    return text;
  }
}

/** Read a verified payload without invoking caller-defined getters. */
export function boundMysqlDecimalText(value: unknown): string | undefined {
  return typeof value === 'object' && value !== null ? decimalText.get(value) : undefined;
}
