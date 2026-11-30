import {fail} from '../../core/errors.js';
import type {RelationalTransaction} from '../../models/relational.js';

export type MysqlSavepointAction = 'create' | 'rollback' | 'release';

/** Run a native savepoint command inside a managed MySQL transaction. */
export async function mysqlSavepoint(
  transaction: RelationalTransaction,
  name: string,
  action: MysqlSavepointAction = 'create'
): Promise<void> {
  if (typeof name !== 'string' || name.length < 1 || name.length > 64 ||
      !/^[A-Za-z_]/.test(name) || /[^A-Za-z0-9_]/.test(name))
    throw fail('INVALID_INPUT', 'Invalid MySQL savepoint name');

  let command: string;
  switch (action) {
    case 'create': command = 'SAVEPOINT'; break;
    case 'rollback': command = 'ROLLBACK TO SAVEPOINT'; break;
    case 'release': command = 'RELEASE SAVEPOINT'; break;
    default: throw fail('INVALID_INPUT', 'Invalid MySQL savepoint action');
  }
  await transaction.queryText(command + ' `' + name + '`');
}
