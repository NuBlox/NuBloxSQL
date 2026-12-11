import {fail} from '../../core/errors.js';

const timeValues = new WeakMap<object, {text: string; body: Buffer}>();
const timePattern = /^(-?)([0-9]{2,3}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,6}))?$/;

/** Exact signed MySQL TIME bind value, including elapsed hours and microseconds. */
export class MysqlTime {
  declare private readonly timeBrand: void;

  constructor(text: string) {
    const parts = typeof text === 'string' && text.length <= 17 ? timePattern.exec(text) : null;
    if (!parts || parts[0] !== text)
      throw fail('INVALID_INPUT', 'Invalid MySQL TIME syntax');

    const hours = Number(parts[2]);
    const minutes = Number(parts[3]);
    const seconds = Number(parts[4]);
    const microseconds = Number((parts[5] ?? '').padEnd(6, '0'));
    const wholeSeconds = hours * 3600 + minutes * 60 + seconds;
    const maxSeconds = 838 * 3600 + 59 * 60 + 59;
    if (minutes > 59 || seconds > 59 || wholeSeconds > maxSeconds ||
        (wholeSeconds === maxSeconds && microseconds > 0))
      throw fail('INVALID_INPUT', 'MySQL TIME exceeds the supported range');

    // The first byte is the native TIME body length. Zero has no sign or
    // components, and whole seconds omit the four-byte microsecond field.
    const length = microseconds > 0 ? 12 : wholeSeconds > 0 ? 8 : 0;
    const body = Buffer.alloc(length + 1);
    body[0] = length;
    if (length > 0) {
      body[1] = parts[1] === '-' ? 1 : 0;
      body.writeUInt32LE(Math.floor(hours / 24), 2);
      body[6] = hours % 24;
      body[7] = minutes;
      body[8] = seconds;
    }
    if (length === 12) body.writeUInt32LE(microseconds, 9);
    timeValues.set(this, {text, body});
    Object.freeze(this);
  }

  get text(): string {
    const value = timeValues.get(this);
    if (!value) throw fail('INVALID_INPUT', 'Invalid MySQL TIME value');
    return value.text;
  }
}

/** Internal packet bytes from a validated instance, without invoking getters. */
export function boundMysqlTime(value: unknown): Buffer | undefined {
  return typeof value === 'object' && value !== null ? timeValues.get(value)?.body : undefined;
}
