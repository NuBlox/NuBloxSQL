import {fail} from '../../core/errors.js';
import type {OperationOptions} from '../../core/resources.js';
import type {PooledRelationalSession} from '../../core/pooling.js';
import type {RelationalSession} from '../../models/relational.js';

export const mysqlGrantRead = Symbol('MySQL current grant read');
export const maxMysqlGrantRoles = 256;
const maxMysqlGrantStatements = 1024;

/** Read MySQL's native grants for the current account and its enabled roles. */
export async function readMysqlEffectiveGrants(
  session: RelationalSession | PooledRelationalSession,
  options: OperationOptions = {}
): Promise<readonly string[]> {
  if(session?.info?.engine!=='mysql')
    throw fail('UNSUPPORTED_ENGINE','Grant discovery requires a MySQL session');
  if(!options||typeof options!=='object'||Array.isArray(options)||
     Object.keys(options).some(key=>key!=='signal'&&key!=='timeoutMs'))
    throw fail('INVALID_INPUT','Invalid MySQL grant operation options');
  const operation={...options,[mysqlGrantRead]:true};
  const result=await session.queryText('SHOW GRANTS FOR CURRENT_USER',operation);
  if(result.columns.length!==1||!result.rowValues?.length)
    throw fail('PROTOCOL_ERROR','Invalid MySQL grant result');
  if(result.rowValues.length>maxMysqlGrantStatements)
    throw fail('RESOURCE_LIMIT','MySQL grant result exceeds the statement limit');
  const grants:string[]=[];
  for(const row of result.rowValues){
    if(!Array.isArray(row)||row.length!==1||typeof row[0]!=='string'||
       (!row[0].startsWith('GRANT ')&&!row[0].startsWith('REVOKE ')))
      throw fail('PROTOCOL_ERROR','Invalid MySQL grant statement');
    grants.push(row[0]);
  }
  return Object.freeze(grants.sort());
}

export type MysqlPrivilegeScope = 'global' | 'schema' | 'table' | 'column' | 'procedure' | 'function';

export interface MysqlPrivilegeGrant {
  readonly action: 'grant' | 'revoke';
  readonly scope: MysqlPrivilegeScope;
  /** Privilege names are server-returned keywords, including dynamic names. */
  readonly privilege: string;
  /** MySQL grant spelling, including any wildcard escapes. */
  readonly schema: string | null;
  readonly object: string | null;
  readonly column: string | null;
  readonly grantable: boolean;
}

interface GrantToken {
  readonly value: string;
  readonly quoted: boolean;
}

function invalidGrant(): never {
  throw fail('PROTOCOL_ERROR','Unexpected MySQL object grant format');
}

function grantTokens(statement: string): GrantToken[] {
  const tokens: GrantToken[] = [];
  const token = /\s*(?:`((?:[^`]|\x60\x60)*)`|"((?:[^"]|"")*)"|([.*,()@])|([^\s.*(),@`"]+))/gy;
  for (let offset = 0; offset < statement.length;) {
    token.lastIndex = offset;
    const match = token.exec(statement);
    if (!match) return invalidGrant();
    const [, backtick, doubleQuote, punctuation, word] = match;
    const value = backtick?.replaceAll('``','`') ?? doubleQuote?.replaceAll('""','"') ?? punctuation ?? word;
    tokens.push({value, quoted: backtick !== undefined || doubleQuote !== undefined});
    if (tokens.length > 8192) throw fail('RESOURCE_LIMIT','MySQL grant exceeds the token limit');
    offset = token.lastIndex;
  }
  return tokens;
}

const maxTypedPrivileges = 8192;

function appendObjectPrivileges(statement: string, grants: MysqlPrivilegeGrant[]): void {
  const tokens = grantTokens(statement);
  const action = tokens[0]?.value === 'GRANT' ? 'grant' : 'revoke';
  const recipient = action === 'grant' ? 'TO' : 'FROM';
  const at = (index: number, value: string) => tokens[index]?.quoted === false && tokens[index].value === value;
  // A role assignment has an account separator before its recipient and no ON clause.
  if (at(1,'PROXY')) return;
  let on = 1;
  for (; on < tokens.length && !at(on,'ON'); on++) {
    if (at(on,'@')) return;
  }
  if (on === tokens.length) return invalidGrant();

  let position = on + 1;
  const objectKeyword = at(position,'PROCEDURE') ? 'procedure' : at(position,'FUNCTION') ? 'function' : null;
  if (objectKeyword || at(position,'TABLE')) position++;
  const global = at(position,'*');
  const schemaToken = tokens[position++];
  if (!schemaToken || !at(position++,'.')) return invalidGrant();
  const wildcard = at(position,'*');
  const objectToken = tokens[position++];
  if (!objectToken || (global && !wildcard) || !at(position++,recipient)) return invalidGrant();
  const schema = global ? null : schemaToken.value;
  const object = wildcard ? null : objectToken.value;
  const scope = objectKeyword ?? (global ? 'global' : wildcard ? 'schema' : 'table');
  // SHOW GRANTS FOR CURRENT_USER emits one recipient. The final clause applies
  // to every privilege on this statement.
  if (!tokens[position] || !at(position+1,'@') || !tokens[position+2]) return invalidGrant();
  position += 3;
  const grantable = action === 'grant' && at(position,'WITH') && at(position+1,'GRANT') &&
    at(position+2,'OPTION') && position + 3 === tokens.length;
  if (!grantable && position !== tokens.length) return invalidGrant();

  function add(privilege: string, column: string | null) {
    if (grants.length >= maxTypedPrivileges)
      throw fail('RESOURCE_LIMIT','MySQL typed grants exceed the privilege limit');
    grants.push(Object.freeze({action, scope:column === null ? scope : 'column',
      privilege, schema, object, column, grantable}));
  }

  position = 1;
  while (position < on) {
    const words: string[] = [];
    while (position < on && !at(position,',') && !at(position,'(')) {
      const token = tokens[position++];
      if (token.quoted || !/^[A-Z0-9_]+$/.test(token.value)) return invalidGrant();
      words.push(token.value);
    }
    if (words.length === 0) return invalidGrant();
    const privilege = words.join(' ');
    if (at(position,'(')) {
      if (scope !== 'table') return invalidGrant();
      do {
        const column = tokens[++position];
        if (!column || (!column.quoted && /^[.*,()@]$/.test(column.value))) return invalidGrant();
        add(privilege,column.value);
        position++;
      } while (at(position,','));
      if (!at(position++,')')) return invalidGrant();
    } else {
      add(privilege,null);
    }
    if (position < on && (!at(position++,',') || position === on)) return invalidGrant();
  }
}

/** Read typed object and global privileges, including partial revokes, for the calling account. */
export async function readMysqlPrivilegeGrants(
  session: RelationalSession | PooledRelationalSession,
  options: OperationOptions = {}
): Promise<readonly MysqlPrivilegeGrant[]> {
  const grants: MysqlPrivilegeGrant[] = [];
  for (const statement of await readMysqlEffectiveGrants(session,options))
    appendObjectPrivileges(statement,grants);
  return Object.freeze(grants);
}
