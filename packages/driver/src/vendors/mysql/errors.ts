import {DriverError} from '../../core/errors.js';
import {errorPacket} from './protocol/results.js';
export function serverPacket(buf:Buffer):Buffer{
  if(buf[0]===255){
    const {code,state}=errorPacket(buf);
    // Server text may echo bound values, query text and account details.
    throw new DriverError('DATABASE_ERROR','MySQL rejected the command',{vendorCode:code,sqlState:state});
  }
  return buf;
}
export function eof(buf:Buffer):boolean{return buf[0]===254&&buf.length<9;}
export function isOk(buf:Buffer):boolean{return buf[0]===0;}

