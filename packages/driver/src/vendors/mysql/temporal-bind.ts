import {fail} from '../../core/errors.js';
import {T} from './protocol/primitives.js';

const temporalValues = new WeakMap<object, {text: string; type: number; body: Buffer}>();
const timePattern = /^(-?)([0-9]{2,3}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,6}))?$/;
const datePattern = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
const dateTimePattern = /^([0-9]{4})-([0-9]{2})-([0-9]{2}) ([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,6}))?$/;

function temporalText(target: object, label: string): string {
  const value = temporalValues.get(target);
  if (!value) throw fail('INVALID_INPUT', 'Invalid MySQL ' + label + ' value');
  return value.text;
}

function bindCalendar(target: object, text: string, dateOnly: boolean): void {
  const type = dateOnly ? T.DATE : T.DATETIME;
  const label = dateOnly ? 'DATE' : 'DATETIME';
  const pattern = dateOnly ? datePattern : dateTimePattern;
  const parts = typeof text === 'string' && text.length <= 26 ? pattern.exec(text) : null;
  if (!parts || parts[0] !== text)
    throw fail('INVALID_INPUT', 'Invalid MySQL ' + label + ' syntax');
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const hour = Number(parts[4] ?? 0);
  const minute = Number(parts[5] ?? 0);
  const second = Number(parts[6] ?? 0);
  const microseconds = Number((parts[7] ?? '').padEnd(6, '0'));
  if (month > 12 || day > 31 || hour > 23 || minute > 59 || second > 59)
    throw fail('INVALID_INPUT', 'MySQL ' + label + ' component exceeds the supported range');

  // Preserve permitted zero components. MySQL applies the target SQL mode
  // and calendar rules. Midnight, whole seconds and microseconds have
  // progressively longer representations in the prepared protocol.
  let length = year || month || day ? 4 : 0;
  if (hour || minute || second) length = 7;
  if (microseconds) length = 11;
  const body = Buffer.alloc(length + 1);
  body[0] = length;
  if (length > 0) {
    body.writeUInt16LE(year, 1);
    body[3] = month;
    body[4] = day;
  }
  if (length >= 7) {
    body[5] = hour;
    body[6] = minute;
    body[7] = second;
  }
  if (length === 11) body.writeUInt32LE(microseconds, 8);
  temporalValues.set(target, {text, type, body});
  Object.freeze(target);
}

/** Exact MySQL DATE bind value with calendar fields and no timezone. */
export class MysqlDate {
  declare private readonly dateBrand: void;

  constructor(text: string) {
    bindCalendar(this, text, true);
  }

  get text(): string {
    return temporalText(this, 'DATE');
  }
}

/** Exact MySQL DATETIME bind value with optional fractional seconds. */
export class MysqlDateTime {
  declare private readonly dateTimeBrand: void;

  constructor(text: string) {
    bindCalendar(this, text, false);
  }

  get text(): string {
    return temporalText(this, 'DATETIME');
  }
}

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
    temporalValues.set(this, {text, type: T.TIME, body});
    Object.freeze(this);
  }

  get text(): string {
    return temporalText(this, 'TIME');
  }
}

/** Internal packet bytes from a validated instance, without invoking getters. */
export function boundMysqlTemporal(value: unknown): {type: number; body: Buffer} | undefined {
  return typeof value === 'object' && value !== null ? temporalValues.get(value) : undefined;
}
