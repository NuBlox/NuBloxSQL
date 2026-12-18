/**
 * Compile-only, strict consumer contract for the packaged driver's root.
 * A change that breaks a promised preview usage must fail CI, even if a
 * runtime JavaScript smoke test still succeeds.
 */
import {
  connectDatabase,createDatabasePool,DriverError,MysqlSession,
  type BindValue,type DatabaseTarget,type MysqlTarget,
  type SessionInfo,type MysqlTlsInfo,type MysqlColumn,type QueryResult,
  type RelationalSession,type RelationalTransaction,
  type RelationalPreparedStatement,type RelationalCursor,
  type RelationalCursorRow,type CursorOptions,
  type RelationalRowStream,type RowStreamOptions,
  type OperationOptions,type DatabasePool,type PoolOptions,
  type PoolStats,type PooledRelationalSession,
  streamMysqlText,type MysqlTextStreamEvent,type MysqlTextStreamSummary,type MysqlTextStreamVisitor,
  describeMysqlPreparedStatement,type MysqlPreparedStatementDescription,
  readMysqlDiagnostics,type MysqlDiagnostic,type MysqlDiagnosticPage,type MysqlDiagnosticPageOptions
} from '@nublox/driver';

type Equal<A,B>=
  (<T>()=>T extends A?1:2) extends
  (<T>()=>T extends B?1:2)?true:false;
type Assert<T extends true>=T;
type _ConnectArgument=Assert<Equal<Parameters<typeof connectDatabase>[0],DatabaseTarget>>;
type _ConnectResult=Assert<Equal<Awaited<ReturnType<typeof connectDatabase>>,RelationalSession>>;
type _PoolArgument=Assert<Equal<Parameters<typeof createDatabasePool>[0],DatabaseTarget>>;
type _PoolOptions=Assert<Equal<Parameters<typeof createDatabasePool>[1],PoolOptions>>;
type _PoolResult=Assert<Equal<ReturnType<typeof createDatabasePool>,DatabasePool>>;
type _TargetSecurity=Assert<Equal<MysqlTarget['security'],'verified-tls'|'isolated-local'>>;
type _Values=Assert<Equal<BindValue,null|boolean|string|number|bigint|Uint8Array|MysqlDecimal|MysqlJson|MysqlLongData|MysqlDate|MysqlDateTime|MysqlTime>>;
type _Rows=Assert<Equal<QueryResult['rowValues'],unknown[][]|undefined>>;
type _AffectedRows=Assert<Equal<QueryResult['affectedRows'],number|bigint>>;
type _InsertId=Assert<Equal<QueryResult['insertId'],number|bigint>>;
type _PoolCounterKeys=Assert<Equal<keyof PoolStats,
  'size'|'idle'|'active'|'connecting'|'pending'|'created'|'discarded'|
  'expired'|'healthChecks'|'healthFailures'|'acquireTimeouts'>>;
type _DriverErrors=Assert<Equal<
  Extract<DriverError['code'],'TIMEOUT'|'TRANSACTION_OUTCOME_UNKNOWN'>,
  'TIMEOUT'|'TRANSACTION_OUTCOME_UNKNOWN'
>>;
type _ErrorSqlState=Assert<Equal<DriverError['sqlState'],string|null>>;

const target:MysqlTarget={
  engine:'mysql',host:'localhost',port:3306,user:'app',password:'redacted',
  security:'verified-tls',ca:'test-only-cert',serverName:'localhost',
  timeoutMs:3000,queueTimeoutMs:500,statementCacheSize:8
};
const alsoTarget:DatabaseTarget=target;
const timeout:OperationOptions={signal:new AbortController().signal,timeoutMs:5000};
const cursorOptions:CursorOptions={...timeout,fetchSize:16};
const streamOptions:RowStreamOptions={...cursorOptions,highWaterMark:2};
const options:PoolOptions={maxConnections:2,maxPendingAcquisitions:8,acquireTimeoutMs:1200,
  idleTimeoutMs:10000,maxConnectionLifetimeMs:300000,healthCheckTimeoutMs:2000};
const _engine:SessionInfo['engine']='mysql';
const _model:SessionInfo['model']='relational';
const _field:Pick<MysqlColumn,'name'|'table'|'unsigned'>={
  name:'id',table:null,unsigned:false
};
const _cursorRow:RelationalCursorRow={row:{id:1n},values:[1n]};
const _runtimeClass:typeof MysqlSession=MysqlSession;
const _error=new DriverError('CONNECTION_CLOSED','redacted');

async function consumerUsage(session:RelationalSession,pool:DatabasePool,
  tx:RelationalTransaction,statement:RelationalPreparedStatement,
  cursor:RelationalCursor):Promise<void>{
  const r:QueryResult=await session.query('SELECT ? AS value',[42n],timeout);
  const exactAffected:bigint=BigInt(r.affectedRows);
  const exactInsertId:bigint=BigInt(r.insertId);
  // @ts-expect-error an acknowledgement may exceed safe number precision
  const unsafeNumber:number=r.insertId;
  void [exactAffected,exactInsertId,unsafeNumber];
  const sets:QueryResult[]=await session.queryResults('SELECT ?',[1],timeout);
  const unprepared:QueryResult=await session.queryText('SHOW COUNT(*) WARNINGS',timeout);
  const unpreparedSets:QueryResult[]=await session.queryTextResults('SELECT 1',timeout);
  const visit:MysqlTextStreamVisitor=async (event:MysqlTextStreamEvent)=>{
    if(event.kind==='row'){
      const values:readonly unknown[]=event.values;
      void values;
    }
  };
  const streamed:MysqlTextStreamSummary=await streamMysqlText(session,'SELECT 1',visit,timeout);
  const leased:Promise<MysqlTextStreamSummary>=pool.withConnection(
    lease=>streamMysqlText(lease,'SELECT 1',visit,timeout)
  );
  const transactional:MysqlTextStreamSummary=await streamMysqlText(tx,'SELECT 1',visit);
  // @ts-expect-error transaction text streams use the enclosing operation options
  await streamMysqlText(tx,'SELECT 1',visit,timeout);
  void [streamed,leased,transactional];
  const description:MysqlPreparedStatementDescription=
    await describeMysqlPreparedStatement(session,'SELECT CAST(? AS SIGNED) AS value',timeout);
  const nativeColumns:readonly Readonly<MysqlColumn>[]=description.columns;
  const descriptionFromPool=await pool.withConnection(lease=>
    describeMysqlPreparedStatement(lease,'SELECT 1',timeout));
  void [nativeColumns,descriptionFromPool.warnings];
  // @ts-expect-error immutable prepare-time metadata
  description.columns[0].name='different';
  const diagnosticOptions:MysqlDiagnosticPageOptions={...timeout,limit:8};
  const diagnostics:MysqlDiagnosticPage=await pool.withConnection(async lease=>{
    const page=await readMysqlDiagnostics(lease,diagnosticOptions);
    return page.nextOffset===null?page:
      readMysqlDiagnostics(lease,{...diagnosticOptions,offset:page.nextOffset});
  });
  const conditions:readonly MysqlDiagnostic[]=diagnostics.conditions;
  const total:bigint=BigInt(diagnostics.totalConditions);
  void [conditions,total];
  // @ts-expect-error immutable diagnostic codes
  conditions[0].code=0;
  const prepared:RelationalPreparedStatement=await session.prepare('SELECT ?',timeout);
  await prepared.execute([2],timeout);
  await prepared.executeResults([3],timeout);
  await prepared.close();
  const row:RelationalCursorRow=(await cursor.next()).value;
  const tuple:readonly unknown[]=row.values;
  await cursor.close();
  const inside:QueryResult=await tx.query('SELECT ?',[3]);
  const other:QueryResult[]=await tx.queryResults('SELECT ?',[4]);
  const diagnostic:QueryResult=await tx.queryText('SELECT 1');
  const diagnosticSets:QueryResult[]=await tx.queryTextResults('SELECT 1');
  const elapsed=await session.withCursor('SELECT ?',[5],async iterator=>{
    let count=0;
    for await(const item of iterator)count+=item.values.length;
    return count;
  },cursorOptions);
  const rowStreamCount:number=await session.withRowStream('SELECT ?',[6],
    async (stream:RelationalRowStream)=>{
      const iterator:AsyncIterator<RelationalCursorRow>=
        stream[Symbol.asyncIterator]();
      const next=await iterator.next();
      const columns:readonly MysqlColumn[]=stream.columns;
      const keys:readonly string[]=stream.columnKeys;
      const buffered:number=stream.readableLength;
      void [next,columns,keys,buffered];
      return 1;
    },streamOptions);
  const inTransaction:QueryResult=await session.transaction(
    async t=>t.query('SELECT 1'),timeout);
  const p:PooledRelationalSession=await pool.withConnection(async lease=>lease);
  const value:QueryResult=await p.query('SELECT ?',[5],timeout);
  const poolText:QueryResult=await p.queryText('SHOW COUNT(*) WARNINGS',timeout);
  const poolTextSets:QueryResult[]=await p.queryTextResults('SELECT 1',timeout);
  const poolStreamCount:number=await p.withRowStream('SELECT ?',[7],
    async rows=>{for await(const item of rows){void item.values;break;}return 1;},
    streamOptions);
  const poolInfo:Readonly<PoolStats>=pool.stats;
  const isClosed:boolean=pool.closed;
  const info:Readonly<SessionInfo>=session.info;
  const cipher:MysqlTlsInfo|undefined=p.info.tls;
  if(cipher){
    const protocol:string=cipher.protocol;
    void protocol;
    // @ts-expect-error TLS information is immutable
    cipher.cipherSuite='other';
  }
  void [r,sets,row,tuple,inside,other,elapsed,inTransaction,value,poolInfo,
    isClosed,info,_engine,_model,_field,_cursorRow,_runtimeClass,_error,alsoTarget,
    rowStreamCount,poolStreamCount,unprepared,unpreparedSets,diagnostic,
    diagnosticSets,poolText,poolTextSets];
  await pool.close();
}

// @ts-expect-error only MySQL is currently a supported target
const unsupported:DatabaseTarget={...target,engine:'postgres'};
// @ts-expect-error statement cache size must be numeric
const invalidCache:MysqlTarget={...target,statementCacheSize:'8'};
// @ts-expect-error security modes are intentionally restricted
const insecure:MysqlTarget={...target,security:'plaintext'};
const strictTls:MysqlTarget={...target,security:'verified-tls',minTlsVersion:'TLSv1.3'};
// @ts-expect-error the minimum cannot allow a TLS version below 1.2
const weakTls:MysqlTarget={...strictTls,minTlsVersion:'TLSv1.1'};
// @ts-expect-error database parameters cannot be arbitrary nested objects
const badValue:BindValue={inject:'something'};
// @ts-expect-error a bounded pool requires maxConnections
const missingPoolSize:PoolOptions={};
// @ts-expect-error cursor fetchSize cannot be a string
const invalidCursor:CursorOptions={fetchSize:'25'};
const invalidTextBind=(session:RelationalSession)=>{
  // @ts-expect-error raw SQL does not accept bound parameter arrays
  return session.queryText('SELECT ?', [42]);
};
// @ts-expect-error object-mode stream highWaterMark must be numeric
const invalidStream:RowStreamOptions={highWaterMark:'8'};
// @ts-expect-error error identifiers cannot be arbitrary strings
const arbitraryError=new DriverError('SOME_NEW_ERROR','message');
// @ts-expect-error the driver does not expose an unreviewed root symbol
import {connectPostgres} from '@nublox/driver';

void [unsupported,insecure,badValue,missingPoolSize,invalidCursor,arbitraryError,
  consumerUsage,connectPostgres,options,alsoTarget,invalidStream,invalidTextBind,
  invalidCache];

import {listMysqlSchemas,type MysqlSchema,type MysqlSchemaPage,type MysqlSchemaPageOptions} from '@nublox/driver';
async function catalogueUsage(session:RelationalSession,lease:PooledRelationalSession){
  const opts:MysqlSchemaPageOptions={limit:32,offset:0,...timeout};
  const page:MysqlSchemaPage=await listMysqlSchemas(session,opts);
  const schemas:readonly MysqlSchema[]=page.schemas;
  await listMysqlSchemas(lease,{offset:page.nextOffset??0});
  // @ts-expect-error immutable catalogue result
  schemas.push({name:'x',defaultCharacterSet:'utf8mb4',defaultCollation:'utf8mb4_bin'});
  // @ts-expect-error page limit is numeric
  await listMysqlSchemas(session,{limit:'32'});
}
void catalogueUsage;

import {listMysqlTables,type MysqlTable,type MysqlTablePage} from '@nublox/driver';
async function tableCatalogueUsage(session:RelationalSession,lease:PooledRelationalSession){
  const page:MysqlTablePage=await listMysqlTables(session,'app',{
    limit:32,includeComments:true,includeStorageStats:true,...timeout
  });
  const entries:readonly MysqlTable[]=page.tables;
  const comment:string|null|undefined=entries[0].comment;
  const rowCount:bigint|null|undefined=entries[0].storageStats?.rowCountEstimate;
  void comment;
  void rowCount;
  await listMysqlTables(lease,'app',{offset:page.nextOffset??0});
  // @ts-expect-error exact schema name is required
  await listMysqlTables(session);
  // @ts-expect-error read-only table metadata
  entries[0].name='other';
}
void tableCatalogueUsage;

import {getMysqlSpatialReferenceSystem,listMysqlColumns,listMysqlSpatialReferenceSystems,
  type MysqlDeclaredColumn,type MysqlColumnPage,type MysqlSpatialReferenceSystem,
  type MysqlSpatialReferenceSystemPage} from '@nublox/driver';
async function columnCatalogueUsage(session:RelationalSession,lease:PooledRelationalSession){
  const page:MysqlColumnPage=await listMysqlColumns(session,'app','items',{limit:32,includeComments:true,...timeout});
  const entries:readonly MysqlDeclaredColumn[]=page.columns;
  const comment:string|undefined=entries[0].comment;
  void comment;
  const visibility:boolean|undefined=entries[0].visible;
  const storage:'VIRTUAL'|'STORED'|undefined=entries[0].generation?.storage;
  const spatialReferenceSystemId:number|undefined=entries[0].spatialReferenceSystemId;
  const autoIncrement:boolean|undefined=entries[0].autoIncrement;
  const defaultValue=entries[0].defaultValue;
  if(defaultValue){
    const kind:'literal'|'expression'=defaultValue.kind;
    const value:string=defaultValue.value;
    void kind;
    void value;
    // @ts-expect-error immutable native default metadata
    defaultValue.value='';
  }
  void visibility;
  void storage;
  void autoIncrement;
  if(spatialReferenceSystemId!==undefined){
    const reference:MysqlSpatialReferenceSystem|null=
      await getMysqlSpatialReferenceSystem(lease,spatialReferenceSystemId,timeout);
    if(reference){
      const definition:string=reference.definition;
      void definition;
      // @ts-expect-error immutable native spatial definition
      reference.definition='';
    }
  }
  // @ts-expect-error immutable visibility metadata
  entries[0].visible=false;
  await listMysqlColumns(lease,'app','items',{offset:page.nextOffset??0});
  const systems:MysqlSpatialReferenceSystemPage=await listMysqlSpatialReferenceSystems(lease,{limit:8,...timeout});
  if(systems.nextOffset!==null)
    await listMysqlSpatialReferenceSystems(lease,{offset:systems.nextOffset});
  // @ts-expect-error immutable spatial reference inventory
  systems.systems.pop();
  // @ts-expect-error table name required
  await listMysqlColumns(session,'app');
  // @ts-expect-error immutable metadata
  entries[0].ordinalPosition=2;
  // @ts-expect-error immutable spatial reference metadata
  entries[0].spatialReferenceSystemId=4326;
}
void columnCatalogueUsage;

import {listMysqlIndexes,type MysqlIndexComponent,type MysqlIndexPage} from '@nublox/driver';
async function indexCatalogueUsage(session:RelationalSession,lease:PooledRelationalSession){
  const page:MysqlIndexPage=await listMysqlIndexes(session,'app','items',{limit:32,...timeout});
  const entries:readonly MysqlIndexComponent[]=page.components;
  const estimates=await listMysqlIndexes(lease,'app','items',{includeCardinality:true,offset:page.nextOffset??0});
  const estimate:bigint|null|undefined=estimates.components[0]?.cardinalityEstimate;
  void estimate;
  // @ts-expect-error immutable index metadata
  entries[0].position=2;
}
void indexCatalogueUsage;

import {listMysqlKeys,type MysqlKeyComponent,type MysqlKeyPage} from '@nublox/driver';
async function keyCatalogueUsage(session:RelationalSession,lease:PooledRelationalSession){
  const page:MysqlKeyPage=await listMysqlKeys(session,'app','items',{limit:32,...timeout});
  await listMysqlKeys(lease,'app','items',{offset:page.nextOffset??0});
  for(const component of page.components){
    const key:MysqlKeyComponent=component;
    if(key.type==='FOREIGN KEY'){
      const schema:string=key.reference.schema;
      void schema;
      // @ts-expect-error immutable referenced column
      key.reference.column='other';
    }else{
      const reference:null=key.reference;
      void reference;
    }
  }
}
void keyCatalogueUsage;

import {listMysqlConstraints,type MysqlConstraint,type MysqlConstraintType,type MysqlConstraintPage,type MysqlReferentialAction} from '@nublox/driver';
async function constraintCatalogueUsage(session:RelationalSession,lease:PooledRelationalSession){
  const page:MysqlConstraintPage=await listMysqlConstraints(session,'app','items',{limit:32,...timeout});
  await listMysqlConstraints(lease,'app','items',{offset:page.nextOffset??0});
  for(const constraint of page.constraints){
    const row:MysqlConstraint=constraint;
    const kind:MysqlConstraintType=row.type;
    void kind;
    if(row.type==='FOREIGN KEY'&&row.actions){
      const action:MysqlReferentialAction=row.actions.delete;
      void action;
      // @ts-expect-error immutable referential action
      row.actions.update='NO ACTION';
    }
  }
}
void constraintCatalogueUsage;

import {listMysqlDependencies,type MysqlDependency,type MysqlDependencyDirection,type MysqlDependencyPage} from '@nublox/driver';
async function dependencyCatalogueUsage(session:RelationalSession,lease:PooledRelationalSession){
  const direction:MysqlDependencyDirection='incoming';
  const page:MysqlDependencyPage=await listMysqlDependencies(session,'app','items',direction,{...timeout});
  await listMysqlDependencies(lease,'app','items','outgoing',{offset:page.nextOffset??0});
  for(const edge of page.dependencies){
    const dependency:MysqlDependency=edge;
    const target:string=dependency.reference.table;
    void target;
    // @ts-expect-error immutable endpoint
    dependency.reference.table='other';
  }
}
void dependencyCatalogueUsage;

import {mysqlSavepoint,type MysqlSavepointAction,type TransactionIsolationLevel,type TransactionOptions} from '@nublox/driver';
async function transactionControlsUsage(session:RelationalSession,lease:PooledRelationalSession){
  const isolationLevel:TransactionIsolationLevel='read-committed';
  const options:TransactionOptions={...timeout,isolationLevel,accessMode:'read-only'};
  const release:MysqlSavepointAction='release';
  await session.transaction(async tx=>{
    await mysqlSavepoint(tx,'before_work');
    await mysqlSavepoint(tx,'before_work',release);
  },options);
  await lease.transaction(async tx=>tx.query('SELECT 1'),options);
  // @ts-expect-error isolation levels are closed
  await session.transaction(async()=>{}, {isolationLevel:'snapshot'});
}
void transactionControlsUsage;

import {readMysqlSessionCounters,readMysqlSessionState,type MysqlSessionCounters,type MysqlSessionState,type PoolAcquisitionOptions} from '@nublox/driver';
function cancellableCheckout(pool:DatabasePool,signal:AbortSignal){
  const acquisition:PoolAcquisitionOptions={signal};
  return pool.withConnection(lease=>lease.queryText('SELECT 1'),acquisition);
}
void cancellableCheckout;
async function sessionStateUsage(session:RelationalSession,lease:PooledRelationalSession){
  const snapshot:MysqlSessionState=await readMysqlSessionState(session,timeout);
  await readMysqlSessionState(lease);
  const counters:MysqlSessionCounters=await readMysqlSessionCounters(lease,timeout);
  const executed:bigint=counters.preparedStatementsExecuted;
  void executed;
  // @ts-expect-error immutable native counter snapshot
  counters.questions=0n;
  // @ts-expect-error immutable session snapshot
  snapshot.timeZone='SYSTEM';
}
void sessionStateUsage;

import {MysqlDecimal,MysqlJson} from '@nublox/driver';
import {MysqlDate,MysqlDateTime,MysqlTime} from '@nublox/driver';
async function calendarUsage(session:RelationalSession) {
  const values:readonly BindValue[]=[
    new MysqlDate('2024-02-29'),new MysqlDateTime('2024-02-29 12:34:56.123456')
  ];
  await session.query('SELECT CAST(? AS DATE), CAST(? AS DATETIME(6))',values);
  // @ts-expect-error DATETIME uses explicit local calendar text
  new MysqlDateTime(new Date());
}
void calendarUsage;
async function timeUsage(session:RelationalSession) {
  const value:BindValue=new MysqlTime('-26:03:04.123456');
  await session.query('SELECT CAST(? AS TIME(6))',[value]);
  // @ts-expect-error TIME values require explicit duration text
  new MysqlTime(123);
}
void timeUsage;
async function decimalBindingUsage(session:RelationalSession){
  const value:BindValue=new MysqlDecimal('12345678901234567890.001');
  await session.query('SELECT CAST(? AS DECIMAL(30,3))',[value]);
  // @ts-expect-error exact decimal input is text
  new MysqlDecimal(123.001);
}
void decimalBindingUsage;
async function jsonBindingUsage(session:RelationalSession){
  const value:BindValue=new MysqlJson('{"id":18446744073709551615}');
  await session.query('SELECT CAST(? AS JSON)',[value]);
  // @ts-expect-error JSON bindings take serialized text
  new MysqlJson({id:1});
}
void jsonBindingUsage;

import {insertMysqlRows,type MysqlInsertTarget} from '@nublox/driver';
async function bulkInsertUsage(session:RelationalSession,lease:PooledRelationalSession){
  const destination:MysqlInsertTarget={schema:'app',table:'items',columns:['id','label']};
  const rows:readonly (readonly BindValue[])[]=[[1,'a'],[2,null]];
  await insertMysqlRows(session,destination,rows,timeout);
  await insertMysqlRows(lease,destination,rows);
  await lease.transaction(async tx=>{
    await insertMysqlRows(tx,destination,rows);
    // @ts-expect-error transaction operation options belong to the enclosing scope
    await insertMysqlRows(tx,destination,rows,timeout);
  });
}
void bulkInsertUsage;

import {getMysqlRoutineDefinition,listMysqlRoutines,listMysqlRoutineParameters,type MysqlRoutineKind,type MysqlRoutinePage,type MysqlRoutineParameter,type MysqlRoutineParameterPage} from '@nublox/driver';
async function routineCatalogueUsage(session:RelationalSession,lease:PooledRelationalSession){
  const page:MysqlRoutinePage=await listMysqlRoutines(session,'app',{limit:12,...timeout});
  for(const routine of page.routines){
    const kind:MysqlRoutineKind=routine.kind;
    const params:MysqlRoutineParameterPage=await listMysqlRoutineParameters(lease,'app',routine.name,kind,{limit:12});
    for(const parameter of params.parameters){
      const declared:MysqlRoutineParameter=parameter;
      void declared;
      // @ts-expect-error immutable routine parameter metadata
      parameter.ordinalPosition=4;
    }
    const definition=await getMysqlRoutineDefinition(lease,'app',routine.name,kind);
    if(definition){
      const body:string|null=definition.body;
      void body;
      // @ts-expect-error immutable routine definition
      definition.body='other';
    }
  }
}
void routineCatalogueUsage;

import {executeMysqlBatch,MysqlBatchError,type MysqlBatchOptions,type MysqlBatchResult} from '@nublox/driver';
async function batchUsage(session:RelationalSession){
 const options:MysqlBatchOptions={mode:'non-atomic',...timeout};
 try{
  const streamedText=new MysqlLongData(3,async function*(){yield Uint8Array.of(0xe9,0x9b,0xaa);},'utf8');
  const result:MysqlBatchResult=await executeMysqlBatch(session,'SELECT ?',[[streamedText],[2]],options);
  for(const item of result.items){
   if(item.status==='acknowledged') item.results[0].rowValues;
   else item.error.vendorCode;
  }
 }catch(error){if(error instanceof MysqlBatchError)error.inFlightIndex;}
 // @ts-expect-error explicit atomicity is required
 await executeMysqlBatch(session,'SELECT ?',[[1]],timeout);
}
void batchUsage;

import {listMysqlTriggers,type MysqlTrigger,type MysqlTriggerPage} from '@nublox/driver';
async function triggerCatalogueUsage(lease:PooledRelationalSession){
 const page:MysqlTriggerPage=await listMysqlTriggers(lease,'app',{limit:4,...timeout});
 for(const trigger of page.triggers){
  const declared:MysqlTrigger=trigger;
  void declared;
  // @ts-expect-error immutable trigger metadata
  trigger.actionOrder=4;
 }
}
void triggerCatalogueUsage;

import {listMysqlEvents,type MysqlEvent,type MysqlEventPage,type MysqlEventSchedule} from '@nublox/driver';
async function eventCatalogueUsage(lease:PooledRelationalSession){
 const page:MysqlEventPage=await listMysqlEvents(lease,'app',{limit:4,...timeout});
 for(const event of page.events){
  const declared:MysqlEvent=event;
  const schedule:MysqlEventSchedule=declared.schedule;
  if(schedule.kind==='ONE TIME'){
   const time:string=schedule.executeAt;
   void time;
  }else{
   const interval:string=schedule.intervalValue;
   void interval;
  }
  // @ts-expect-error immutable event metadata
  event.timeZone='SYSTEM';
 }
}
void eventCatalogueUsage;

import {listMysqlPartitions,type MysqlPartition,type MysqlPartitionPage} from '@nublox/driver';
async function partitionCatalogueUsage(lease:PooledRelationalSession){
 const page:MysqlPartitionPage=await listMysqlPartitions(lease,'app','items',{limit:4,...timeout});
 for(const partition of page.partitions){
  const declared:MysqlPartition=partition;
  void declared.subpartition?.ordinalPosition;
  // @ts-expect-error immutable partition metadata
  partition.ordinalPosition=4;
 }
}
void partitionCatalogueUsage;

import {getMysqlObjectDefinition,type MysqlObjectDefinition,type MysqlObjectIdentity} from '@nublox/driver';
async function objectDefinitionUsage(lease:PooledRelationalSession){
 const object:MysqlObjectIdentity={kind:'view',schema:'app',name:'summary'};
 const result:MysqlObjectDefinition=await getMysqlObjectDefinition(lease,object,timeout);
 const ddl:string|null=result.definition;
 void ddl;
 // @ts-expect-error an object name is required for a view
 await getMysqlObjectDefinition(lease,{kind:'view',schema:'app'});
}
void objectDefinitionUsage;

import {listMysqlStorageEngines,type MysqlStorageEngine,type MysqlStorageEnginePage} from '@nublox/driver';
async function storageEngineUsage(lease:PooledRelationalSession){
 const page:MysqlStorageEnginePage=await listMysqlStorageEngines(lease,{limit:4,...timeout});
 for(const engine of page.engines){
  const declared:MysqlStorageEngine=engine;
  void declared.savepoints;
  // @ts-expect-error immutable storage engine metadata
  engine.transactions=false;
 }
}
void storageEngineUsage;

import {listMysqlInnoDbTableStorage,type MysqlInnoDbTableStoragePage,listMysqlInnoDbTablespaces,type MysqlInnoDbTablespace,type MysqlInnoDbTablespacePage} from '@nublox/driver';
async function tablespaceUsage(lease:PooledRelationalSession){
 const storage:MysqlInnoDbTableStoragePage=await listMysqlInnoDbTableStorage(lease,{limit:4,...timeout});
 const tableId:bigint|undefined=storage.entries[0]?.tableId;
 void tableId;
 const page:MysqlInnoDbTablespacePage=await listMysqlInnoDbTablespaces(lease,{limit:4,...timeout});
 for(const space of page.tablespaces){
  const declared:MysqlInnoDbTablespace=space;
  const bytes:bigint|null=declared.allocatedSizeBytes;
  void bytes;
  // @ts-expect-error immutable native tablespace metadata
  space.pageSizeBytes=1;
 }
}
void tablespaceUsage;

import {listMysqlRoles,readMysqlAccountIdentity,type MysqlAccountIdentity,type MysqlRole,type MysqlRolePage,type MysqlRoleScope} from '@nublox/driver';
async function accountCatalogueUsage(lease:PooledRelationalSession){
 const identity:MysqlAccountIdentity=await readMysqlAccountIdentity(lease,timeout);
 const scope:MysqlRoleScope='applicable';
 const page:MysqlRolePage=await listMysqlRoles(lease,scope,{limit:4,...timeout});
 for(const role of page.roles){
  const declared:MysqlRole=role;
  void declared.grant?.grantable;
 }
 // @ts-expect-error identity metadata is immutable
 identity.effectiveAccount='other';
}
void accountCatalogueUsage;

import {readMysqlEffectiveGrants} from '@nublox/driver';
async function effectiveGrantsUsage(lease:PooledRelationalSession){
 const grants:readonly string[]=await readMysqlEffectiveGrants(lease,timeout);
 void grants;
}
void effectiveGrantsUsage;

import {listMysqlCharacterSets,listMysqlCollations,readMysqlCharacterDefaults,type MysqlCharacterDefaults,type MysqlCharacterSetPage,type MysqlCollationOptions,type MysqlCollationPage} from '@nublox/driver';
async function characterCatalogueUsage(lease:PooledRelationalSession){
 const defaults:MysqlCharacterDefaults=await readMysqlCharacterDefaults(lease,timeout);
 const sets:MysqlCharacterSetPage=await listMysqlCharacterSets(lease,{limit:4,...timeout});
 const options:MysqlCollationOptions={characterSet:defaults.databaseCharacterSet,limit:8};
 const collations:MysqlCollationPage=await listMysqlCollations(lease,options);
 void collations.nextOffset;
 // @ts-expect-error character set rows are immutable
 sets.characterSets[0].maxBytesPerCharacter=1;
}
void characterCatalogueUsage;

import {readMysqlPrivilegeGrants,type MysqlPrivilegeGrant,type MysqlPrivilegeScope} from '@nublox/driver';
async function typedPrivilegeUsage(lease:PooledRelationalSession) {
 const grants:readonly MysqlPrivilegeGrant[]=await readMysqlPrivilegeGrants(lease,timeout);
 const scope:MysqlPrivilegeScope|undefined=grants[0]?.scope;
 void scope;
}
void typedPrivilegeUsage;

import {readMysqlServerConfiguration,type MysqlServerConfiguration} from '@nublox/driver';
async function serverConfigurationUsage(lease:PooledRelationalSession) {
 const settings:MysqlServerConfiguration=await readMysqlServerConfiguration(lease,timeout);
 const tableNameMode:0|1|2=settings.lowerCaseTableNames;
 void tableNameMode;
}
void serverConfigurationUsage;

import {listMysqlViewDependencies,listMysqlViews,type MysqlView,type MysqlViewDependencyPage,type MysqlViewPage} from '@nublox/driver';
async function viewDependencyUsage(lease:PooledRelationalSession) {
 const page:MysqlViewDependencyPage=await listMysqlViewDependencies(lease,'app','reports','outgoing',timeout);
 void page.dependencies;
}
void viewDependencyUsage;

async function viewDeclarationUsage(lease:PooledRelationalSession) {
 const page:MysqlViewPage=await listMysqlViews(lease,'app',{...timeout,limit:8});
 const view:MysqlView|undefined=page.views[0];
 return view?.checkOption;
}
void viewDeclarationUsage;

import {MysqlLongData} from '@nublox/driver';
async function longDataUsage(lease:PooledRelationalSession) {
 const data=new MysqlLongData(2,async function*(signal) {
  signal.throwIfAborted();
  yield new Uint8Array([7,8]);
 });
 await lease.query('INSERT INTO files (payload) VALUES (?)',[data],timeout);
 const text:BindValue=new MysqlLongData(3,async function*(signal) {
  signal.throwIfAborted();
  yield Uint8Array.of(0xe9,0x9b,0xaa);
 },'utf8');
 await lease.query('INSERT INTO files (caption) VALUES (?)',[text],timeout);
 await lease.withRowStream('SELECT CAST(? AS CHAR)',[text],async rows=>{
  for await(const row of rows)void row.values;
 },{fetchSize:1,highWaterMark:1});
}
void longDataUsage;
