import {capabilitySet,type CapabilitySet,type DriverCapability} from '../../core/capabilities.js';
import {F} from './protocol/primitives.js';
/** Limited experimental feature set; actual support is version-qualified by live tests. */
export const mysqlCapabilities=capabilitySet('sql.server-prepared','sql.transaction','sql.metadata.basic','sql.prepared-multi-results');

/** Report driver facilities and independently negotiated wire features. */
export function negotiatedMysqlCapabilities(flags:number):CapabilitySet{
  const values:DriverCapability[]=[...mysqlCapabilities];
  if(flags&F.SESSION_TRACK)values.push('mysql.protocol.session-track');
  if(flags&F.DEPRECATE_EOF)values.push('mysql.protocol.replacement-eof');
  return capabilitySet(...values,'mysql.text-streaming','mysql.prepared-long-text',
    'mysql.prepared-long-data-batch','mysql.prepared-long-data-cursor');
}
