import type {Socket} from 'node:net';
import {LIMIT} from './primitives.js';
import {DriverError,fail} from '../../../core/errors.js';

export const MAX_FRAME_PAYLOAD=0xffffff;
const MAX_QUEUED_MESSAGES=1024;
const RESUME_QUEUED_MESSAGES=MAX_QUEUED_MESSAGES/2;
/** Avoid two asynchronous socket writes for ordinary small Classic commands. */
const INLINE_FRAME_BYTES=4096;
const EMPTY_CHUNK=Buffer.alloc(0);

type Waiter={resolve:(body:Buffer)=>void;reject:(error:Error)=>void};

/** Incremental MySQL Classic frame codec. An application message can span
 * multiple 24-bit frames; a full-sized final frame requires an empty trailer.
 * Sequence numbers are shared by both directions of the current exchange. */
export class PacketStream {
  private socket:Socket|null=null;
  private readonly queue:Buffer[]=[];
  private readonly waiters:Waiter[]=[];
  /** Socket close/error may occur without invoking an outstanding write callback. */
  private readonly pendingWrites=new Set<(error:Error)=>void>();
  private queuedBytes=0;
  private deferredChunk:Buffer|null=null;
  private demandReads=false;
  private demandFrame:Buffer|null=null;
  private sequence=0;
  private failure:Error|null=null;
  private fatalListener:((error:Error)=>void)|null=null;

  private readonly header=Buffer.alloc(4);
  private headerRead=0;
  private frameRemaining=-1;
  private readonly fragments:Buffer[]=[];
  private logicalBytes=0;

  private readonly onData=(chunk:Buffer):void=>{
    if(this.deferredChunk){
      this.abort(fail('RESOURCE_LIMIT','MySQL socket delivered data while receive buffer was paused'));
      return;
    }
    this.feed(chunk);
  };
  private readonly onError=(error:Error):void=>this.abort(error);
  private readonly onEnd=():void=>this.abort(new Error('Database connection closed'));

  constructor(socket:Socket){this.attach(socket);}

  /** The authenticated owner must be invalidated immediately on loss of its
   * transport, including idle disconnects with no pending read waiter. */
  onFatal(listener:(error:Error)=>void):void {
    this.fatalListener=listener;
    if(this.failure)listener(this.failure);
  }

  /** Detach during STARTTLS, then attach the authenticated TLS socket. */
  attach(socket:Socket):void {
    this.detach();
    if(this.failure)throw this.failure;
    this.socket=socket;
    socket.on('data',this.onData);
    socket.on('error',this.onError);
    socket.on('end',this.onEnd);
    socket.on('close',this.onEnd);
  }
  detach():void {
    if(!this.socket)return;
    this.socket.off('data',this.onData);
    this.socket.off('error',this.onError);
    this.socket.off('end',this.onEnd);
    this.socket.off('close',this.onEnd);
    this.socket=null;
  }
  reset():void {
    if(this.failure)throw this.failure;
    if(this.queue.length||this.deferredChunk||this.headerRead||this.frameRemaining!==-1||this.logicalBytes)
      throw new Error('Unexpected unread MySQL traffic');
    this.sequence=0;
  }

  /** Switch an exclusive clean exchange to one logical packet per read.
   * A paused visitor therefore retains at most the rest of one data delivery. */
  beginDemandReads():void {
    this.reset();
    this.demandReads=true;
  }
  endDemandReads():void {
    this.demandReads=false;
    if(this.failure)throw this.failure;
    if(this.deferredChunk===EMPTY_CHUNK)this.deferredChunk=null;
    if(this.queue.length||this.deferredChunk||this.headerRead||this.frameRemaining!==-1||this.logicalBytes)
      throw fail('PROTOCOL_ERROR','Unexpected unread MySQL traffic after text result');
    this.socket?.resume();
  }

  private finish():boolean {
    const body=this.fragments.length===1?this.fragments[0]:
      Buffer.concat(this.fragments,this.logicalBytes);
    this.fragments.length=0;
    this.logicalBytes=0;
    return this.deliver(body);
  }

  private deliver(body:Buffer):boolean {
    if(this.waiters.length)this.waiters.shift()!.resolve(body);
    else {
      this.queue.push(body);
      this.queuedBytes+=body.length;
      if(this.queuedBytes>LIMIT)
        throw fail('RESOURCE_LIMIT','Queued MySQL messages exceeded limit');
      return this.demandReads||this.queue.length===MAX_QUEUED_MESSAGES;
    }
    return this.demandReads;
  }

  private defer(chunk:Buffer,offset:number):void {
    // Keep only the rest of this delivery. TCP/TLS pause prevents further
    // deliveries until the consumer drains the decoded messages.
    if(chunk.length-offset>LIMIT-this.queuedBytes)
      throw fail('RESOURCE_LIMIT','Queued MySQL messages exceeded limit');
    this.deferredChunk=offset===chunk.length?EMPTY_CHUNK:chunk.subarray(offset);
    this.socket?.pause();
  }

  /** Parse without repeatedly copying growing multi-megabyte TCP buffers.
   * Keep only bounded subarray references until one logical message completes. */
  private feed(chunk:Buffer):void {
    if(this.failure)return;
    try {
      if(this.queue.length===MAX_QUEUED_MESSAGES){
        this.defer(chunk,0);
        return;
      }
      let offset=0;
      while(offset<chunk.length||this.frameRemaining===0){
        if(this.frameRemaining===-1){
          let seq:number;
          let length:number;
          if(this.headerRead===0&&chunk.length-offset>=4){
            // Most TCP deliveries contain an entire 4-byte frame header.
            // Parse directly from the existing chunk: avoid copying every
            // header into scratch memory on this common path. Keep the
            // scratch buffer for headers split across TCP data events.
            length=chunk[offset]|(chunk[offset+1]<<8)|(chunk[offset+2]<<16);
            seq=chunk[offset+3];
            offset+=4;
          }else{
            const take=Math.min(4-this.headerRead,chunk.length-offset);
            chunk.copy(this.header,this.headerRead,offset,offset+take);
            offset+=take;
            this.headerRead+=take;
            if(this.headerRead<4)break;
            seq=this.header[3];
            length=this.header[0]|(this.header[1]<<8)|(this.header[2]<<16);
            this.headerRead=0;
          }
          if(seq!==this.sequence)throw Error('MySQL packet sequence mismatch');
          this.sequence=(this.sequence+1)&255;
          // Bound the advertised length before reading any payload.
          if(this.queuedBytes+this.logicalBytes+length>LIMIT)
            throw fail('RESOURCE_LIMIT','MySQL incoming logical packet exceeded limit');
          // A complete, nonempty single-frame message needs no fragment
          // bookkeeping. Full-size frames still need a continuation header.
          if(this.logicalBytes===0&&length>0&&length<MAX_FRAME_PAYLOAD&&
            length<=chunk.length-offset){
            const end=offset+length;
            const full=this.deliver(chunk.subarray(offset,end));
            offset=end;
            if(full&&(this.demandReads||offset<chunk.length)){
              this.defer(chunk,offset);
              return;
            }
            continue;
          }
          this.frameRemaining=length;
          this.currentFrameLength=length;
        }
        const size=this.frameRemaining;
        if(size===0){
          this.frameRemaining=-1;
          if(this.finish()&&(this.demandReads||offset<chunk.length)){
            this.defer(chunk,offset);
            return;
          }
          continue;
        }
        const take=Math.min(this.frameRemaining,chunk.length-offset);
        if(take){
          if(this.queuedBytes+this.logicalBytes+take>LIMIT)
            throw fail('RESOURCE_LIMIT','MySQL incoming logical packet exceeded limit');
          if(this.demandReads){
            // A peer can split a large frame into arbitrarily small deliveries.
            // Keep one backing buffer per frame regardless of fragmentation.
            const frame=this.demandFrame??=Buffer.allocUnsafe(this.currentFrameLength);
            chunk.copy(frame,this.currentFrameLength-this.frameRemaining,offset,offset+take);
          }else{
            this.fragments.push(chunk.subarray(offset,offset+take));
          }
          this.logicalBytes+=take;
          this.frameRemaining-=take;
          offset+=take;
        }
        if(this.frameRemaining===0){
          if(this.demandFrame){
            this.fragments.push(this.demandFrame);
            this.demandFrame=null;
          }
          this.frameRemaining=-1;
          // A maximum-size frame must be followed by another frame, even
          // when that final frame is zero bytes long.
          if(this.currentFrameLength<MAX_FRAME_PAYLOAD&&this.finish()&&(this.demandReads||offset<chunk.length)){
            this.defer(chunk,offset);
            return;
          }
        }
      }
    }catch(error){
      this.abort(error instanceof DriverError?error:
        fail('PROTOCOL_ERROR','Malformed MySQL Classic packet framing'));
    }
  }

  // Tracks the 24-bit length across multiple TCP data events.
  private currentFrameLength=0;

  abort(error:Error):void {
    if(this.failure)return;
    this.failure=error;
    this.demandFrame=null;
    this.fragments.length=0;
    this.logicalBytes=0;
    this.queue.length=0;
    this.queuedBytes=0;
    this.deferredChunk=null;
    for(const waiter of this.waiters.splice(0))waiter.reject(error);
    // Do not leave send() pending forever when Node never calls a write
    // callback after the underlying socket has been destroyed.
    for(const rejectWrite of [...this.pendingWrites])rejectWrite(error);
    this.fatalListener?.(error);
  }
  get hasBufferedPackets():boolean {return this.queue.length!==0;}
  private resumeDeferred():void {
    const chunk=this.deferredChunk;
    if(!chunk)return;
    this.deferredChunk=null;
    this.feed(chunk);
    if(this.failure)throw this.failure;
    if(!this.deferredChunk)this.socket?.resume();
  }

  tryRead():Buffer|undefined {
    if(this.failure)throw this.failure;
    if(this.demandReads&&!this.queue.length)this.resumeDeferred();
    if(this.queue.length){
      const body=this.queue.shift()!;
      this.queuedBytes-=body.length;
      if(!this.demandReads&&this.queue.length<=RESUME_QUEUED_MESSAGES)this.resumeDeferred();
      return body;
    }
  }
  async read():Promise<Buffer> {
    return this.tryRead()??new Promise<Buffer>((resolve,reject)=>this.waiters.push({resolve,reject}));
  }
  /** Resolve on the write callback, or reject on either callback failure or
   * stream abort. Node does not guarantee a callback on every destroyed write. */
  private writeFrame(socket:Socket,frame:Buffer):Promise<void>{
    if(this.failure)return Promise.reject(this.failure);
    return new Promise<void>((resolve,reject)=>{
      let settled=false;
      const rejectWrite=(error:Error):void=>{
        if(settled)return;
        settled=true;
        this.pendingWrites.delete(rejectWrite);
        reject(error);
      };
      this.pendingWrites.add(rejectWrite);
      try{
        socket.write(frame,error=>{
          if(error){rejectWrite(error);return;}
          if(this.failure){rejectWrite(this.failure);return;}
          if(settled)return;
          settled=true;
          this.pendingWrites.delete(rejectWrite);
          resolve();
        });
      }catch(error){
        rejectWrite(error instanceof Error?error:
          new Error('Native MySQL socket write failed'));
      }
    });
  }
  async send(body:Buffer):Promise<void> {
    if(this.failure)throw this.failure;
    if(body.length>LIMIT)throw new RangeError('MySQL outbound logical packet exceeded limit');
    const socket=this.socket;
    if(!socket)throw new Error('MySQL packet stream has no attached socket');
    let offset=0;
    try{
      do{
        // A socket may close while an earlier write callback is pending.
        // Never emit another frame after that transport has failed.
        if(this.failure)throw this.failure;
        const length=Math.min(MAX_FRAME_PAYLOAD,body.length-offset);
        const header=Buffer.allocUnsafe(4);
        header[0]=length&255;header[1]=(length>>8)&255;
        header[2]=(length>>16)&255;header[3]=this.sequence;
        this.sequence=(this.sequence+1)&255;
        if(length<=INLINE_FRAME_BYTES){
          // A bounded copy lets ordinary commands use one socket write.
          const frame=Buffer.allocUnsafe(4+length);
          header.copy(frame);
          if(length)body.copy(frame,4,offset,offset+length);
          await this.writeFrame(socket,frame);
        }else{
          // Larger frames retain the original zero-copy payload slice.
          await this.writeFrame(socket,header);
          // Do not send the payload if its header write lost the socket.
          if(this.failure)throw this.failure;
          await this.writeFrame(socket,body.subarray(offset,offset+length));
        }
        if(this.failure)throw this.failure;
        offset+=length;
        if(length<MAX_FRAME_PAYLOAD)break;
      }while(true);
    }catch{
      // A partially written command may have reached the server. Never
      // retry or reuse its sequence state; do not reveal raw callback errors.
      const error=this.failure??fail('CONNECTION_CLOSED',
        'Native MySQL transport failed during write');
      this.abort(error);
      socket.destroy();
      throw error;
    }
  }
  destroy():void {
    const socket=this.socket;
    this.abort(new Error('Connection closed'));
    this.detach();
    socket?.destroy();
  }
}
