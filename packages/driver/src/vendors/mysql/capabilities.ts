import {capabilitySet,type CapabilitySet,type DriverCapability} from '../../core/capabilities.js';
import {F} from './protocol/primitives.js';
/** Limited experimental feature set; actual support is version-qualified by live tests. */
export const mysqlCapabilities=capabilitySet('sql.server-prepared','sql.transaction','sql.metadata.basic','sql.prepared-multi-results');

/** Report negotiated wire features only, never infer configuration or privilege.
 * Each optional bit is independent. Keep the original baseline identifiers. */
export function negotiatedMysqlCapabilities(flags:number):CapabilitySet{
  const values:DriverCapability[]=[...mysqlCapabilities];
  if(flags&F.SESSION_TRACK)values.push('mysql.protocol.session-track');
  if(flags&F.DEPRECATE_EOF)values.push('mysql.protocol.replacement-eof');
  return capabilitySet(...values);
}
