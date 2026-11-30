import {fail} from '../../core/errors.js';

export function quoteMysqlIdentifier(name: unknown, errorMessage = 'Invalid MySQL object identifier'): string {
  // MySQL table and column identifiers are limited to 64 BMP characters.
  if (typeof name !== 'string' || name.length < 1 || name.length > 64 ||
      /[\u0000\uD800-\uDFFF]/.test(name) || name.endsWith(' '))
    throw fail('INVALID_INPUT', errorMessage);
  return '`' + name.replaceAll('`', '``') + '`';
}
