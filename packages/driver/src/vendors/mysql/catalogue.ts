import {fail} from '../../core/errors.js';
import type {OperationOptions} from '../../core/resources.js';
import type {RelationalSession} from '../../models/relational.js';
import type {PooledRelationalSession} from '../../core/pooling.js';

export interface MysqlSchema {
  readonly name:string;
  readonly defaultCharacterSet:string;
  readonly defaultCollation:string;
}
export interface MysqlSchemaPageOptions extends OperationOptions {
  /** Page size, 1–256, default 64. */
  readonly limit?:number;
  /** Zero-based offset, 0–1,000,000, default 0. */
  readonly offset?:number;
}
interface MysqlCommentPageOptions extends MysqlSchemaPageOptions {
  /** Include the server's catalogue comment on each entry. */
  readonly includeComments?:boolean;
}
interface MysqlTablePageOptions extends MysqlCommentPageOptions {
  /** Include the storage-engine statistics reported by MySQL. */
  readonly includeStorageStats?:boolean;
}
interface MysqlIndexPageOptions extends MysqlSchemaPageOptions {
  /** Include MySQL's estimated distinct key counts. */
  readonly includeCardinality?:boolean;
}
export interface MysqlSchemaPage {
  readonly schemas:readonly MysqlSchema[];
  /** Null when the current page has no further visible row. */
  readonly nextOffset:number|null;
}

const SCHEMA_FIELDS=['SCHEMA_NAME','DEFAULT_CHARACTER_SET_NAME','DEFAULT_COLLATION_NAME']
  .map(catalogueUtf8Field).join(', ');
const SQL='SELECT '+SCHEMA_FIELDS+
  ' FROM INFORMATION_SCHEMA.SCHEMATA ORDER BY CAST(SCHEMA_NAME AS BINARY) LIMIT ? OFFSET ?';

/** A bounded read of the catalogue visible to this authenticated session.
 * Uses one existing native prepared operation; no privileged connection,
 * automatic retry, state change or snapshot claim. */
export async function listMysqlSchemas(
  session:RelationalSession|PooledRelationalSession,
  options:MysqlSchemaPageOptions={}
):Promise<MysqlSchemaPage>{
  if(!options||typeof options!=='object'||Array.isArray(options))
    throw fail('INVALID_INPUT','Invalid MySQL schema page options');
  const limit=options.limit===undefined?64:options.limit;
  const offset=options.offset===undefined?0:options.offset;
  if(!Number.isSafeInteger(limit)||limit<1||limit>256||
     !Number.isSafeInteger(offset)||offset<0||offset>1_000_000)
    throw fail('INVALID_INPUT','MySQL schema page bounds exceeded');
  if(session?.info?.engine!=='mysql')
    throw fail('UNSUPPORTED_ENGINE','MySQL schema discovery requires a MySQL session');
  const result=await session.query(SQL,[limit+1,offset],
    {signal:options.signal,timeoutMs:options.timeoutMs});
  const rows=result.rowValues;
  if(!Array.isArray(rows)||rows.length>limit+1)
    throw fail('PROTOCOL_ERROR','Invalid MySQL schema catalogue result');
  const schemas:MysqlSchema[]=[];
  const names=new Set<string>();
  for(const row of rows){
    if(!Array.isArray(row)||row.length!==3)
      throw fail('PROTOCOL_ERROR','Invalid MySQL schema catalogue row');
    const [name,defaultCharacterSet,defaultCollation]=row.map(decodeCatalogueUtf8);
    if(!catalogueText(name)||!catalogueText(defaultCharacterSet)||!catalogueText(defaultCollation))
      throw fail('PROTOCOL_ERROR','Invalid MySQL schema catalogue row');
    if(names.has(name))throw fail('PROTOCOL_ERROR','Duplicate MySQL schema catalogue name');
    names.add(name);
    schemas.push(Object.freeze({name,defaultCharacterSet,defaultCollation}));
  }
  const hasMore=schemas.length>limit;
  if(hasMore&&offset+limit>1_000_000)
    throw fail('RESOURCE_LIMIT','MySQL schema pagination offset exceeds supported limit');
  return Object.freeze({
    schemas:Object.freeze(schemas.slice(0,limit)),
    nextOffset:hasMore?offset+limit:null
  });
}

/** Server-reported table/view kind is preserved, including future kinds. */
export interface MysqlTable {
  readonly schema:string;
  readonly name:string;
  readonly type:string;
  readonly engine:string|null;
  readonly collation:string|null;
  readonly rowFormat?:string|null;
  /** MySQL's TABLE_COMMENT when requested, including native NULL, view or engine text. */
  readonly comment?:string|null;
  /** Native, potentially cached storage-engine statistics when requested. */
  readonly storageStats?:{
    readonly rowCountEstimate:bigint|null;
    readonly dataLengthBytes:bigint|null;
    readonly indexLengthBytes:bigint|null;
    readonly dataFreeBytes:bigint|null;
  };
}
export interface MysqlTablePage {
  readonly tables:readonly MysqlTable[];
  readonly nextOffset:number|null;
}
const TABLE_FIELDS=['TABLE_SCHEMA','TABLE_NAME','TABLE_TYPE','ENGINE','TABLE_COLLATION','ROW_FORMAT']
  .map(catalogueUtf8Field).join(', ');
const TABLE_SCOPE=
  ' FROM INFORMATION_SCHEMA.TABLES WHERE CAST(TABLE_SCHEMA AS BINARY)=CAST(? AS BINARY) '+
  'ORDER BY CAST(TABLE_NAME AS BINARY) LIMIT ? OFFSET ?';
const TABLE_COMMENT_FIELD=', '+catalogueUtf8Field('TABLE_COMMENT');
const TABLE_STORAGE_FIELDS=', TABLE_ROWS, DATA_LENGTH, INDEX_LENGTH, DATA_FREE';

/** Use the exact schema name returned by listMysqlSchemas. No identifier
 * interpolation, implicit USE, permission inference or temporary-table listing. */
export async function listMysqlTables(
  session:RelationalSession|PooledRelationalSession,
  schema:string,
  options:MysqlTablePageOptions={}
):Promise<MysqlTablePage>{
  if(typeof schema!=='string'||schema.length===0||schema.length>128||
     [...schema].length>64||schema.includes('\0'))
    throw fail('INVALID_INPUT','Invalid MySQL catalogue schema name');
  if(!options||typeof options!=='object'||Array.isArray(options))
    throw fail('INVALID_INPUT','Invalid MySQL table page options');
  const {includeComments=false,includeStorageStats=false}=options;
  if(typeof includeComments!=='boolean')
    throw fail('INVALID_INPUT','MySQL includeComments must be boolean');
  if(typeof includeStorageStats!=='boolean')
    throw fail('INVALID_INPUT','MySQL includeStorageStats must be boolean');
  const limit=options.limit===undefined?64:options.limit;
  const offset=options.offset===undefined?0:options.offset;
  if(!Number.isSafeInteger(limit)||limit<1||limit>256||
     !Number.isSafeInteger(offset)||offset<0||offset>1_000_000)
    throw fail('INVALID_INPUT','MySQL table page bounds exceeded');
  if(session?.info?.engine!=='mysql')
    throw fail('UNSUPPORTED_ENGINE','MySQL table discovery requires a MySQL session');
  const sql='SELECT '+TABLE_FIELDS+(includeComments?TABLE_COMMENT_FIELD:'')+
    (includeStorageStats?TABLE_STORAGE_FIELDS:'')+TABLE_SCOPE;
  const result=await session.query(sql,[schema,limit+1,offset],
    {signal:options.signal,timeoutMs:options.timeoutMs});
  const rows=result.rowValues;
  if(!Array.isArray(rows)||rows.length>limit+1)
    throw fail('PROTOCOL_ERROR','Invalid MySQL table catalogue result');
  const tables:MysqlTable[]=[];
  const names=new Set<string>();
  const nonempty=(v:unknown):v is string=>typeof v==='string'&&v.length>0;
  const nullable=(v:unknown):v is string|null=>v===null||nonempty(v);
  const textFieldCount=includeComments?7:6;
  const fieldCount=textFieldCount+(includeStorageStats?4:0);
  for(const row of rows){
    if(!Array.isArray(row)||row.length!==fieldCount)
      throw fail('PROTOCOL_ERROR','Invalid MySQL table catalogue row');
    const textFields=includeStorageStats?row.slice(0,textFieldCount):row;
    const [owner,name,type,engine,collation,rowFormat,comment]=textFields.map(decodeCatalogueUtf8);
    if(owner!==schema||!nonempty(name)||!nonempty(type)||!nullable(engine)||!nullable(collation)||!nullable(rowFormat))
      throw fail('PROTOCOL_ERROR','Invalid MySQL table catalogue row');
    if(names.has(name))throw fail('PROTOCOL_ERROR','Duplicate MySQL table catalogue name');
    names.add(name);
    let storageStats:MysqlTable['storageStats'];
    if(includeStorageStats){
      const [rowCountEstimate,dataLengthBytes,indexLengthBytes,dataFreeBytes]=
        row.slice(textFieldCount).map(value=>value===null?null:unsignedCatalogueBigint(value));
      if(rowCountEstimate===undefined||dataLengthBytes===undefined||
         indexLengthBytes===undefined||dataFreeBytes===undefined)
        throw fail('PROTOCOL_ERROR','Invalid MySQL table storage statistics');
      storageStats=Object.freeze({rowCountEstimate,dataLengthBytes,indexLengthBytes,dataFreeBytes});
    }
    tables.push(Object.freeze({schema:owner,name,type,engine,collation,rowFormat,
      ...(comment===undefined?{}:{comment}),...(storageStats===undefined?{}:{storageStats})}));
  }
  const hasMore=tables.length>limit;
  if(hasMore&&offset+limit>1_000_000)
    throw fail('RESOURCE_LIMIT','MySQL table pagination offset exceeds supported limit');
  return Object.freeze({tables:Object.freeze(tables.slice(0,limit)),
    nextOffset:hasMore?offset+limit:null});
}

/** Declared catalogue metadata, distinct from result-set MysqlColumn. */
export interface MysqlDeclaredColumn {
  readonly schema:string;
  readonly table:string;
  readonly name:string;
  readonly ordinalPosition:number;
  readonly dataType:string;
  readonly columnType:string;
  readonly nullable:boolean;
  readonly characterSet:string|null;
  readonly collation:string|null;
  /** Native catalogue rendering. Null covers both DEFAULT NULL and no DEFAULT clause. */
  readonly defaultValue?:{
    readonly kind:'literal'|'expression';
    readonly value:string;
  }|null;
  /** Whether MySQL declares the column AUTO_INCREMENT. */
  readonly autoIncrement?:boolean;
  /** Declared spatial reference system ID, including zero when explicitly declared. */
  readonly spatialReferenceSystemId?:number;
  /** Whether MySQL includes the column in implicit column lists. */
  readonly visible?:boolean;
  /** Generated-column storage and expression, or null for an ordinary column. */
  readonly generation?:{
    readonly storage:'VIRTUAL'|'STORED';
    readonly expression:string;
  }|null;
  /** MySQL's COLUMN_COMMENT when requested, including an empty comment. */
  readonly comment?:string;
}
export interface MysqlColumnPage {
  readonly columns:readonly MysqlDeclaredColumn[];
  readonly nextOffset:number|null;
}
const COLUMN_FIELDS=[
  ...['TABLE_SCHEMA','TABLE_NAME','COLUMN_NAME','DATA_TYPE','COLUMN_TYPE','IS_NULLABLE',
    'CHARACTER_SET_NAME','COLLATION_NAME','EXTRA','GENERATION_EXPRESSION',
    'COLUMN_DEFAULT'].map(catalogueUtf8Field),
  'ORDINAL_POSITION','SRS_ID'
].join(', ');
const COLUMN_SCOPE=
  ' FROM INFORMATION_SCHEMA.COLUMNS WHERE CAST(TABLE_SCHEMA AS BINARY)=CAST(? AS BINARY) '+
  'AND CAST(TABLE_NAME AS BINARY)=CAST(? AS BINARY) ORDER BY ORDINAL_POSITION LIMIT ? OFFSET ?';
const COLUMN_SQL='SELECT '+COLUMN_FIELDS+COLUMN_SCOPE;
const COLUMN_COMMENT_SQL='SELECT '+COLUMN_FIELDS+', '+catalogueUtf8Field('COLUMN_COMMENT')+COLUMN_SCOPE;

/** Exact catalogue names, privilege-scoped, no snapshot or temporary-table claim. */
export async function listMysqlColumns(
  session:RelationalSession|PooledRelationalSession,
  schema:string,table:string,options:MysqlCommentPageOptions={}
):Promise<MysqlColumnPage>{
  for(const name of [schema,table]){
    if(typeof name!=='string'||name.length===0||name.length>128||
       [...name].length>64||name.includes('\0'))
      throw fail('INVALID_INPUT','Invalid MySQL catalogue object name');
  }
  if(!options||typeof options!=='object'||Array.isArray(options))
    throw fail('INVALID_INPUT','Invalid MySQL column page options');
  const {includeComments=false}=options;
  if(typeof includeComments!=='boolean')
    throw fail('INVALID_INPUT','MySQL includeComments must be boolean');
  const limit=options.limit===undefined?64:options.limit;
  const offset=options.offset===undefined?0:options.offset;
  if(!Number.isSafeInteger(limit)||limit<1||limit>256||
     !Number.isSafeInteger(offset)||offset<0||offset>1_000_000)
    throw fail('INVALID_INPUT','MySQL column page bounds exceeded');
  if(session?.info?.engine!=='mysql')
    throw fail('UNSUPPORTED_ENGINE','MySQL column discovery requires a MySQL session');
  const result=await session.query(includeComments?COLUMN_COMMENT_SQL:COLUMN_SQL,[schema,table,limit+1,offset],
    {signal:options.signal,timeoutMs:options.timeoutMs});
  const rows=result.rowValues;
  if(!Array.isArray(rows)||rows.length>limit+1)
    throw fail('PROTOCOL_ERROR','Invalid MySQL column catalogue result');
  const columns:MysqlDeclaredColumn[]=[];
  const names=new Set<string>();
  let previous=0;
  const nonempty=(v:unknown):v is string=>typeof v==='string'&&v.length>0;
  const nullableText=(v:unknown):v is string|null=>v===null||nonempty(v);
  for(const row of rows){
    if(!Array.isArray(row)||row.length!==(includeComments?14:13))
      throw fail('PROTOCOL_ERROR','Invalid MySQL column catalogue row');
    const [owner,object,name,dataType,columnType,nullable,characterSet,collation,extra,expression,defaultText]=
      row.slice(0,11).map(decodeCatalogueUtf8);
    const ordinal=positiveCatalogueInteger(row[11]);
    const srs=row[12]===null?null:unsignedCatalogueId(row[12]);
    const comment=includeComments?decodeCatalogueUtf8(row[13]):undefined;
    if(owner!==schema||object!==table||!nonempty(name)||ordinal===null||
       ordinal<=previous||!nonempty(dataType)||!nonempty(columnType)||
       (nullable!=='YES'&&nullable!=='NO')||!nullableText(characterSet)||
       !nullableText(collation)||extra===null||expression===null||names.has(name))
      throw fail('PROTOCOL_ERROR','Invalid MySQL column catalogue row');
    if(srs===undefined)
      throw fail('PROTOCOL_ERROR','Invalid MySQL column spatial reference system ID');
    if(comment===null)throw fail('PROTOCOL_ERROR','Invalid MySQL column comment');
    const virtual=/(?:^| )VIRTUAL GENERATED(?: |$)/.test(extra);
    const stored=/(?:^| )STORED GENERATED(?: |$)/.test(extra);
    if((virtual&&stored)||((virtual||stored)!==(expression.length>0)))
      throw fail('PROTOCOL_ERROR','Invalid MySQL column generation metadata');
    const generation=virtual||stored
      ?Object.freeze({storage:virtual?'VIRTUAL' as const:'STORED' as const,expression})
      :null;
    const defaultValue:MysqlDeclaredColumn['defaultValue']=defaultText===null?null:Object.freeze({
      kind:/(?:^| )DEFAULT_GENERATED(?: |$)/.test(extra)?'expression':'literal',
      value:defaultText
    });
    previous=ordinal;
    names.add(name);
    columns.push(Object.freeze({schema:owner,table:object,name,ordinalPosition:ordinal,
      dataType,columnType,nullable:nullable==='YES',characterSet,collation,defaultValue,
      autoIncrement:/(?:^| )auto_increment(?: |$)/.test(extra),
      ...(srs===null?{}:{spatialReferenceSystemId:srs}),
      visible:!/(?:^| )INVISIBLE(?: |$)/.test(extra),generation,
      ...(comment===undefined?{}:{comment})}));
  }
  const hasMore=columns.length>limit;
  if(hasMore&&offset+limit>1_000_000)
    throw fail('RESOURCE_LIMIT','MySQL column pagination offset exceeds supported limit');
  return Object.freeze({columns:Object.freeze(columns.slice(0,limit)),
    nextOffset:hasMore?offset+limit:null});
}

export interface MysqlSpatialReferenceSystem {
  readonly id:number;
  readonly name:string;
  readonly organization:string|null;
  readonly organizationCoordinateSystemId:number|null;
  /** MySQL's original Well-Known Text definition, empty for SRID zero. */
  readonly definition:string;
  readonly description:string|null;
}

export interface MysqlSpatialReferenceSystemPage {
  readonly systems:readonly MysqlSpatialReferenceSystem[];
  readonly nextOffset:number|null;
}

const SPATIAL_REFERENCE_SELECT='SELECT SRS_ID, ORGANIZATION_COORDSYS_ID, '+
  ['SRS_NAME','ORGANIZATION','DEFINITION','DESCRIPTION'].map(catalogueUtf8Field).join(', ')+
  ' FROM INFORMATION_SCHEMA.ST_SPATIAL_REFERENCE_SYSTEMS';
const SPATIAL_REFERENCE_SYSTEM_SQL=SPATIAL_REFERENCE_SELECT+' WHERE SRS_ID=? LIMIT 2';
const SPATIAL_REFERENCE_SYSTEM_LIST_SQL=SPATIAL_REFERENCE_SELECT+' ORDER BY SRS_ID LIMIT ? OFFSET ?';

function decodeSpatialReferenceSystem(row:unknown):MysqlSpatialReferenceSystem{
  if(!Array.isArray(row)||row.length!==6)
    throw fail('PROTOCOL_ERROR','Invalid MySQL spatial reference system row');
  const id=unsignedCatalogueId(row[0]);
  const organizationCoordinateSystemId=row[1]===null?null:unsignedCatalogueId(row[1]);
  const [name,organization,definition,description]=row.slice(2).map(decodeCatalogueUtf8);
  if(id===undefined||name===null||definition===null||organizationCoordinateSystemId===undefined)
    throw fail('PROTOCOL_ERROR','Invalid MySQL spatial reference system row');
  return Object.freeze({id,name,organization,organizationCoordinateSystemId,definition,description});
}

/** Read the server's definition for an exact spatial reference system ID. */
export async function getMysqlSpatialReferenceSystem(
  session:RelationalSession|PooledRelationalSession,
  id:number,options:OperationOptions={}
):Promise<MysqlSpatialReferenceSystem|null>{
  if(typeof id!=='number'||unsignedCatalogueId(id)===undefined)
    throw fail('INVALID_INPUT','MySQL spatial reference system ID must be an unsigned 32-bit integer');
  if(session?.info?.engine!=='mysql')
    throw fail('UNSUPPORTED_ENGINE','Spatial reference system discovery requires a MySQL session');
  const {rowValues:rows}=await session.query(SPATIAL_REFERENCE_SYSTEM_SQL,[id],options);
  if(!Array.isArray(rows)||rows.length>1)
    throw fail('PROTOCOL_ERROR','Invalid MySQL spatial reference system result');
  if(rows.length===0)return null;
  const system=decodeSpatialReferenceSystem(rows[0]);
  if(system.id!==id)
    throw fail('PROTOCOL_ERROR','Invalid MySQL spatial reference system row');
  return system;
}

/** Page through the native spatial catalogue in ascending numeric SRID order. */
export async function listMysqlSpatialReferenceSystems(
  session:RelationalSession|PooledRelationalSession,
  options:MysqlSchemaPageOptions={}
):Promise<MysqlSpatialReferenceSystemPage>{
  const {rows,limit,offset}=await readMysqlCatalogue(session,[],options,SPATIAL_REFERENCE_SYSTEM_LIST_SQL);
  const systems:MysqlSpatialReferenceSystem[]=[];
  let previousId=-1;
  for(const row of rows){
    const system=decodeSpatialReferenceSystem(row);
    if(system.id<=previousId)
      throw fail('PROTOCOL_ERROR','Invalid MySQL spatial reference system order');
    previousId=system.id;
    systems.push(system);
  }
  return Object.freeze({systems:Object.freeze(systems.slice(0,limit)),
    nextOffset:catalogueNextOffset(systems.length,limit,offset)});
}

/** One index key part, not an entire index. Composite indexes may span pages. */
export interface MysqlIndexComponent {
  readonly schema:string;
  readonly table:string;
  readonly name:string;
  readonly position:number;
  readonly column:string|null;
  readonly expression:string|null;
  readonly unique:boolean;
  readonly type:string;
  readonly direction:'ASC'|'DESC'|null;
  readonly prefixLength:number|null;
  readonly visible:boolean;
  /** Estimated distinct values for the index prefix ending at this key part. */
  readonly cardinalityEstimate?:bigint|null;
}
export interface MysqlIndexPage {
  readonly components:readonly MysqlIndexComponent[];
  readonly nextOffset:number|null;
}
const INDEX_FIELDS=[
  ...['TABLE_SCHEMA','TABLE_NAME','INDEX_NAME','COLUMN_NAME','EXPRESSION','INDEX_TYPE','COLLATION','IS_VISIBLE']
    .map(catalogueUtf8Field),
  'SEQ_IN_INDEX','NON_UNIQUE','SUB_PART'
].join(', ');
const INDEX_SCOPE=' FROM INFORMATION_SCHEMA.STATISTICS WHERE CAST(TABLE_SCHEMA AS BINARY)=CAST(? AS BINARY) '+
  'AND CAST(TABLE_NAME AS BINARY)=CAST(? AS BINARY) ORDER BY CAST(INDEX_NAME AS BINARY), SEQ_IN_INDEX LIMIT ? OFFSET ?';

/** Exact catalogue names, privilege-scoped, no snapshot or temporary-table claim. */
export async function listMysqlIndexes(
  session:RelationalSession|PooledRelationalSession,
  schema:string,table:string,options:MysqlIndexPageOptions={}
):Promise<MysqlIndexPage>{
  if(!options||typeof options!=='object'||Array.isArray(options))
    throw fail('INVALID_INPUT','Invalid MySQL index page options');
  const {includeCardinality=false}=options;
  if(typeof includeCardinality!=='boolean')
    throw fail('INVALID_INPUT','MySQL includeCardinality must be boolean');
  const sql='SELECT '+INDEX_FIELDS+(includeCardinality?', CARDINALITY':'')+INDEX_SCOPE;
  const {rows, limit, offset} = await readMysqlTableCatalogue(session, schema, table, options, sql);
  const components:MysqlIndexComponent[]=[];
  const seen=new Set<string>();
  for(const row of rows){
    if(!Array.isArray(row)||row.length!==(includeCardinality?12:11))
      throw fail('PROTOCOL_ERROR','Invalid MySQL index catalogue row');
    const [owner,object,name,column,expression,kind,direction,visible]=row.slice(0,8).map(decodeCatalogueUtf8);
    const [sequence,nonUnique,prefix,rawCardinality]=row.slice(8);
    const position=positiveCatalogueInteger(sequence);
    const prefixLength=prefix===null?null:positiveCatalogueInteger(prefix);
    if(owner!==schema||object!==table||!catalogueText(name)||position===null||
       !((catalogueText(column)&&expression===null)||(column===null&&catalogueText(expression)))||
       ![0,1,0n,1n].includes(nonUnique as number|bigint)||!catalogueText(kind)||
       (direction!==null&&direction!=='A'&&direction!=='D')||
       (prefix!==null&&prefixLength===null)||(visible!=='YES'&&visible!=='NO'))
      throw fail('PROTOCOL_ERROR','Invalid MySQL index catalogue row');
    const key=JSON.stringify([name,position]);
    if(seen.has(key))throw fail('PROTOCOL_ERROR','Duplicate MySQL index component');
    seen.add(key);
    let cardinalityEstimate:MysqlIndexComponent['cardinalityEstimate'];
    if(includeCardinality){
      cardinalityEstimate=rawCardinality===null?null:unsignedCatalogueBigint(rawCardinality);
      if(cardinalityEstimate===undefined||
         (cardinalityEstimate!==null&&cardinalityEstimate>0x7fff_ffff_ffff_ffffn))
        throw fail('PROTOCOL_ERROR','Invalid MySQL index cardinality');
    }
    components.push(Object.freeze({schema,table,name,position,column:column as string|null,
      expression:expression as string|null,unique:nonUnique===0||nonUnique===0n,
      type:kind,direction:direction==='A'?'ASC':direction==='D'?'DESC':null,
      prefixLength,visible:visible==='YES',
      ...(cardinalityEstimate===undefined?{}:{cardinalityEstimate})}));
  }
  return Object.freeze({components:Object.freeze(components.slice(0,limit)),
    nextOffset:catalogueNextOffset(components.length,limit,offset)});
}

async function readMysqlTableCatalogue(
  session: RelationalSession | PooledRelationalSession,
  schema: string,
  table: string,
  options: MysqlSchemaPageOptions,
  sql: string
) {
  return readMysqlCatalogue(session, [schema, table], options, sql);
}

async function readMysqlCatalogue(
  session: RelationalSession | PooledRelationalSession,
  names: readonly string[],
  options: MysqlSchemaPageOptions,
  sql: string
) {
  for(const name of names){
    if(typeof name!=='string'||name.length===0||name.length>128||
       [...name].length>64||name.includes('\0'))
      throw fail('INVALID_INPUT','Invalid MySQL catalogue object name');
  }
  if(!options||typeof options!=='object'||Array.isArray(options))
    throw fail('INVALID_INPUT','Invalid MySQL catalogue page options');
  const limit=options.limit===undefined?64:options.limit;
  const offset=options.offset===undefined?0:options.offset;
  if(!Number.isSafeInteger(limit)||limit<1||limit>256||
     !Number.isSafeInteger(offset)||offset<0||offset>1_000_000)
    throw fail('INVALID_INPUT','MySQL catalogue page bounds exceeded');
  if(session?.info?.engine!=='mysql')
    throw fail('UNSUPPORTED_ENGINE','MySQL catalogue discovery requires a MySQL session');
  const result=await session.query(sql,[...names,limit+1,offset],
    {signal:options.signal,timeoutMs:options.timeoutMs});
  const rows=result.rowValues;
  if(!Array.isArray(rows)||rows.length>limit+1)
    throw fail('PROTOCOL_ERROR','Invalid MySQL catalogue result');
  return {rows, limit, offset};
}

function catalogueNextOffset(count: number, limit: number, offset: number): number | null {
  if (count <= limit) return null;
  const nextOffset = offset + limit;
  if (nextOffset > 1_000_000)
    throw fail('RESOURCE_LIMIT', 'MySQL catalogue pagination offset exceeds supported limit');
  return nextOffset;
}

function catalogueText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function positiveCatalogueInteger(value: unknown): number | null {
  const number = typeof value === 'bigint' ? Number(value) : value;
  return typeof number === 'number' && Number.isSafeInteger(number) && number > 0 ? number : null;
}

function unsignedCatalogueId(value:unknown):number|undefined{
  const number=typeof value==='bigint'?Number(value):value;
  return typeof number==='number'&&Number.isInteger(number)&&number>=0&&number<=0xffff_ffff
    ?number:undefined;
}

/** One component of a server-declared primary or foreign key. */
export type MysqlKeyComponent = {
  readonly schema: string;
  readonly table: string;
  readonly name: string;
  readonly position: number;
  readonly column: string;
} & ({
  readonly type: 'PRIMARY KEY';
  readonly reference: null;
} | {
  readonly type: 'FOREIGN KEY';
  readonly reference: {
    readonly schema: string;
    readonly table: string;
    readonly column: string;
    /** Position in the referenced key, when reported by the storage engine. */
    readonly position: number | null;
  };
});

export interface MysqlKeyPage {
  readonly components: readonly MysqlKeyComponent[];
  readonly nextOffset: number | null;
}

const KEY_FIELDS = [
  ...['TABLE_SCHEMA','TABLE_NAME','CONSTRAINT_NAME','COLUMN_NAME',
    'REFERENCED_TABLE_SCHEMA','REFERENCED_TABLE_NAME','REFERENCED_COLUMN_NAME'].map(catalogueUtf8Field),
  'ORDINAL_POSITION','POSITION_IN_UNIQUE_CONSTRAINT'
].join(', ');
const KEY_SELECT = 'SELECT ' + KEY_FIELDS + ' FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE';

const KEY_SQL = [
  KEY_SELECT,
  'WHERE CAST(TABLE_SCHEMA AS BINARY)=CAST(? AS BINARY)',
  'AND CAST(TABLE_NAME AS BINARY)=CAST(? AS BINARY)',
  "AND (CAST(CONSTRAINT_NAME AS BINARY)=CAST('PRIMARY' AS BINARY) OR REFERENCED_TABLE_NAME IS NOT NULL)",
  'ORDER BY CAST(CONSTRAINT_NAME AS BINARY), REFERENCED_TABLE_NAME IS NOT NULL, ORDINAL_POSITION',
  'LIMIT ? OFFSET ?'
].join(' ');

/** Discover visible primary and outbound foreign key components for an exact table. */
export async function listMysqlKeys(
  session: RelationalSession | PooledRelationalSession,
  schema: string,
  table: string,
  options: MysqlSchemaPageOptions = {}
): Promise<MysqlKeyPage> {
  const {rows, limit, offset} = await readMysqlTableCatalogue(session, schema, table, options, KEY_SQL);
  const components: MysqlKeyComponent[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const component = parseMysqlKeyComponent(row);
    if (component.schema !== schema || component.table !== table)
      throw fail('PROTOCOL_ERROR', 'Invalid MySQL key catalogue identity');
    const identity = JSON.stringify([component.type, component.name, component.position]);
    if (seen.has(identity)) throw fail('PROTOCOL_ERROR', 'Duplicate MySQL key component');
    seen.add(identity);
    components.push(component);
  }
  return Object.freeze({
    components: Object.freeze(components.slice(0, limit)),
    nextOffset: catalogueNextOffset(components.length, limit, offset)
  });
}

function parseMysqlKeyComponent(row: unknown): MysqlKeyComponent {
  if (!Array.isArray(row) || row.length !== 9)
    throw fail('PROTOCOL_ERROR', 'Invalid MySQL key catalogue row');
  const [owner, object, name, column, targetSchema, targetTable, targetColumn] =
    row.slice(0, 7).map(decodeCatalogueUtf8);
  const [ordinal, targetOrdinal] = row.slice(7);
  const position = positiveCatalogueInteger(ordinal);
  if (!catalogueText(owner) || !catalogueText(object) || !catalogueText(name) || !catalogueText(column) || position === null)
    throw fail('PROTOCOL_ERROR', 'Invalid MySQL key catalogue row');

  const source = {schema: owner, table: object, name, position, column};
  let component: MysqlKeyComponent;
  if (targetSchema === null && targetTable === null && targetColumn === null && targetOrdinal === null && name === 'PRIMARY') {
    component = {...source, type: 'PRIMARY KEY', reference: null};
  } else {
    const targetPosition = positiveCatalogueInteger(targetOrdinal);
    if (!catalogueText(targetSchema) || !catalogueText(targetTable) || !catalogueText(targetColumn) ||
        (targetOrdinal !== null && targetPosition === null))
      throw fail('PROTOCOL_ERROR', 'Invalid MySQL foreign key reference');
    component = {...source, type: 'FOREIGN KEY', reference: Object.freeze({
      schema: targetSchema, table: targetTable, column: targetColumn, position: targetPosition
    })};
  }
  return Object.freeze(component);
}

export type MysqlConstraintType = 'PRIMARY KEY' | 'FOREIGN KEY' | 'UNIQUE' | 'CHECK';
export type MysqlReferentialAction = 'CASCADE' | 'SET NULL' | 'SET DEFAULT' | 'RESTRICT' | 'NO ACTION';

/** Table-level constraint metadata. Use listMysqlKeys for individual key columns. */
export type MysqlConstraint = {
  readonly schema: string;
  readonly table: string;
  readonly name: string;
} & ({
  readonly type: 'PRIMARY KEY' | 'UNIQUE';
  readonly enforced: true;
} | {
  readonly type: 'CHECK';
  readonly enforced: boolean;
  /** Server-rendered expression, or null when no detail row is visible. */
  readonly clause: string | null;
} | {
  readonly type: 'FOREIGN KEY';
  readonly enforced: true;
  /** Null when no referential detail row is visible. */
  readonly actions: {
    readonly update: MysqlReferentialAction;
    readonly delete: MysqlReferentialAction;
  } | null;
});

export interface MysqlConstraintPage {
  readonly constraints: readonly MysqlConstraint[];
  readonly nextOffset: number | null;
}

const CONSTRAINT_FIELDS = [
  't.TABLE_SCHEMA','t.TABLE_NAME','t.CONSTRAINT_NAME','t.CONSTRAINT_TYPE',
  't.ENFORCED','c.CHECK_CLAUSE','r.UPDATE_RULE','r.DELETE_RULE'
].map(catalogueUtf8Field).join(', ');
const CONSTRAINT_SQL = [
  'SELECT ' + CONSTRAINT_FIELDS,
  'FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS t',
  'LEFT JOIN INFORMATION_SCHEMA.CHECK_CONSTRAINTS c',
  "ON t.CONSTRAINT_TYPE='CHECK' AND CAST(c.CONSTRAINT_SCHEMA AS BINARY)=CAST(t.CONSTRAINT_SCHEMA AS BINARY)",
  'AND CAST(c.CONSTRAINT_NAME AS BINARY)=CAST(t.CONSTRAINT_NAME AS BINARY)',
  'LEFT JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS r',
  "ON t.CONSTRAINT_TYPE='FOREIGN KEY' AND CAST(r.CONSTRAINT_SCHEMA AS BINARY)=CAST(t.CONSTRAINT_SCHEMA AS BINARY)",
  'AND CAST(r.CONSTRAINT_NAME AS BINARY)=CAST(t.CONSTRAINT_NAME AS BINARY) AND CAST(r.TABLE_NAME AS BINARY)=CAST(t.TABLE_NAME AS BINARY)',
  'WHERE CAST(t.TABLE_SCHEMA AS BINARY)=CAST(? AS BINARY)',
  'AND CAST(t.TABLE_NAME AS BINARY)=CAST(? AS BINARY)',
  'ORDER BY CAST(t.CONSTRAINT_NAME AS BINARY), CAST(t.CONSTRAINT_TYPE AS BINARY) LIMIT ? OFFSET ?'
].join(' ');

function isReferentialAction(value: unknown): value is MysqlReferentialAction {
  return value === 'CASCADE' || value === 'SET NULL' || value === 'SET DEFAULT' ||
    value === 'RESTRICT' || value === 'NO ACTION';
}

/** Discover the constraints visible to this session on the exact table. */
export async function listMysqlConstraints(
  session: RelationalSession | PooledRelationalSession,
  schema: string,
  table: string,
  options: MysqlSchemaPageOptions = {}
): Promise<MysqlConstraintPage> {
  const {rows, limit, offset} = await readMysqlTableCatalogue(session, schema, table, options, CONSTRAINT_SQL);
  const constraints: MysqlConstraint[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 8)
      throw fail('PROTOCOL_ERROR', 'Invalid MySQL constraint catalogue row');
    const [owner, object, name, type, enforced, clause, update, remove] = row.map(decodeCatalogueUtf8);
    if (owner !== schema || object !== table || !catalogueText(name))
      throw fail('PROTOCOL_ERROR', 'Invalid MySQL constraint catalogue identity');

    const source = {schema, table, name};
    let constraint: MysqlConstraint;
    if (type === 'CHECK' && (enforced === 'YES' || enforced === 'NO') &&
        (clause === null || catalogueText(clause)) && update === null && remove === null) {
      constraint = {...source, type, enforced: enforced === 'YES', clause};
    } else if (type === 'FOREIGN KEY' && enforced === 'YES' && clause === null) {
      let actions: Extract<MysqlConstraint, {type: 'FOREIGN KEY'}>['actions'] = null;
      if (isReferentialAction(update) && isReferentialAction(remove)) {
        actions = Object.freeze({update, delete: remove});
      } else if (update !== null || remove !== null) {
        throw fail('PROTOCOL_ERROR', 'Invalid MySQL referential actions');
      }
      constraint = {...source, type, enforced: true, actions};
    } else if ((type === 'PRIMARY KEY' || type === 'UNIQUE') && enforced === 'YES' &&
        clause === null && update === null && remove === null) {
      constraint = {...source, type, enforced: true};
    } else {
      throw fail('PROTOCOL_ERROR', 'Invalid MySQL constraint catalogue row');
    }
    const identity = JSON.stringify([type, name]);
    if (seen.has(identity)) throw fail('PROTOCOL_ERROR', 'Duplicate MySQL constraint');
    seen.add(identity);
    constraints.push(Object.freeze(constraint));
  }
  return Object.freeze({
    constraints: Object.freeze(constraints.slice(0, limit)),
    nextOffset: catalogueNextOffset(constraints.length, limit, offset)
  });
}

export type MysqlDependencyDirection = 'incoming' | 'outgoing';
export type MysqlDependency = Extract<MysqlKeyComponent, {type: 'FOREIGN KEY'}>;

export interface MysqlDependencyPage {
  readonly dependencies: readonly MysqlDependency[];
  readonly nextOffset: number | null;
}

const DEPENDENCY_SQL: Readonly<Record<MysqlDependencyDirection, string>> = {
  incoming: [
    KEY_SELECT,
    'WHERE CAST(REFERENCED_TABLE_SCHEMA AS BINARY)=CAST(? AS BINARY)',
    'AND CAST(REFERENCED_TABLE_NAME AS BINARY)=CAST(? AS BINARY)',
    'ORDER BY CAST(TABLE_SCHEMA AS BINARY), CAST(TABLE_NAME AS BINARY),',
    'CAST(CONSTRAINT_NAME AS BINARY), ORDINAL_POSITION LIMIT ? OFFSET ?'
  ].join(' '),
  outgoing: [
    KEY_SELECT,
    'WHERE CAST(TABLE_SCHEMA AS BINARY)=CAST(? AS BINARY)',
    'AND CAST(TABLE_NAME AS BINARY)=CAST(? AS BINARY) AND REFERENCED_TABLE_NAME IS NOT NULL',
    'ORDER BY CAST(CONSTRAINT_NAME AS BINARY), ORDINAL_POSITION LIMIT ? OFFSET ?'
  ].join(' ')
};

/** Read direct foreign key edges incident to an exact table, one row per column pair. */
export async function listMysqlDependencies(
  session: RelationalSession | PooledRelationalSession,
  schema: string,
  table: string,
  direction: MysqlDependencyDirection,
  options: MysqlSchemaPageOptions = {}
): Promise<MysqlDependencyPage> {
  if (direction !== 'incoming' && direction !== 'outgoing')
    throw fail('INVALID_INPUT', 'Invalid MySQL dependency direction');
  const {rows, limit, offset} = await readMysqlTableCatalogue(session, schema, table, options, DEPENDENCY_SQL[direction]);
  const dependencies: MysqlDependency[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const key = parseMysqlKeyComponent(row);
    if (key.type !== 'FOREIGN KEY')
      throw fail('PROTOCOL_ERROR', 'Invalid MySQL dependency key type');
    const endpoint = direction === 'incoming' ? key.reference : key;
    if (endpoint.schema !== schema || endpoint.table !== table)
      throw fail('PROTOCOL_ERROR', 'Invalid MySQL dependency endpoint');
    const identity = JSON.stringify([key.schema, key.table, key.name, key.position]);
    if (seen.has(identity)) throw fail('PROTOCOL_ERROR', 'Duplicate MySQL dependency component');
    seen.add(identity);
    dependencies.push(key);
  }
  return Object.freeze({
    dependencies: Object.freeze(dependencies.slice(0, limit)),
    nextOffset: catalogueNextOffset(dependencies.length, limit, offset)
  });
}

export type MysqlRoutineKind = 'PROCEDURE' | 'FUNCTION';

export interface MysqlRoutine {
  readonly schema: string;
  readonly name: string;
  readonly kind: MysqlRoutineKind;
  readonly returnType: string | null;
  readonly securityType: 'DEFINER' | 'INVOKER';
  readonly deterministic: boolean;
}

export interface MysqlRoutinePage {
  readonly routines: readonly MysqlRoutine[];
  readonly nextOffset: number | null;
}

export interface MysqlRoutineDefinition extends MysqlRoutine {
  /** The server's routine body, or null when it withholds the body. */
  readonly body: string | null;
}

// Normalize MySQL's catalogue text before binary transfer so session result
// charset conversion cannot alter catalogue names, types, or source text.
function catalogueUtf8Field(expression: string): string {
  return 'CAST(CONVERT(' + expression + ' USING utf8mb4) AS BINARY)';
}

const ROUTINE_FIELDS = [
  'ROUTINE_SCHEMA', 'ROUTINE_NAME', 'ROUTINE_TYPE',
  "CASE WHEN ROUTINE_TYPE='FUNCTION' THEN DTD_IDENTIFIER ELSE NULL END",
  'SECURITY_TYPE', 'IS_DETERMINISTIC'
].map(catalogueUtf8Field).join(', ');
const ROUTINE_SCOPE = ' FROM INFORMATION_SCHEMA.ROUTINES WHERE CAST(ROUTINE_SCHEMA AS BINARY)=CAST(? AS BINARY)';
const ROUTINE_LIST_SQL = 'SELECT ' + ROUTINE_FIELDS + ROUTINE_SCOPE +
  ' ORDER BY CAST(ROUTINE_NAME AS BINARY), CAST(ROUTINE_TYPE AS BINARY) LIMIT ? OFFSET ?';

const MAX_ROUTINE_BODY_BYTES = 1_048_576;
const ROUTINE_BODY = catalogueUtf8Field('ROUTINE_DEFINITION');
const ROUTINE_BODY_LENGTH = 'OCTET_LENGTH(' + ROUTINE_BODY + ')';
const ROUTINE_BODY_SQL = 'SELECT ' + ROUTINE_FIELDS +
  ', CASE WHEN ' + ROUTINE_BODY_LENGTH + '<=' + MAX_ROUTINE_BODY_BYTES +
  ' THEN ' + ROUTINE_BODY + ' ELSE NULL END, ' + ROUTINE_BODY_LENGTH + ROUTINE_SCOPE +
  ' AND CAST(ROUTINE_NAME AS BINARY)=CAST(? AS BINARY) AND ROUTINE_TYPE=? LIMIT ? OFFSET ?';

const catalogueUtf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});

function decodeCatalogueUtf8(value: unknown): string | null {
  if (value === null) return null;
  if (!Buffer.isBuffer(value))
    throw fail('PROTOCOL_ERROR','Invalid MySQL catalogue text field');
  try {
    return catalogueUtf8.decode(value);
  } catch {
    throw fail('PROTOCOL_ERROR','Invalid UTF-8 in MySQL catalogue text field');
  }
}

function decodeRoutine(row: readonly unknown[], schema: string): MysqlRoutine {
  const [owner, name, kind, returnType, securityType, deterministic] =
    row.slice(0, 6).map(decodeCatalogueUtf8);
  if (owner !== schema || !catalogueText(name) || (kind !== 'PROCEDURE' && kind !== 'FUNCTION') ||
      (securityType !== 'DEFINER' && securityType !== 'INVOKER') ||
      (deterministic !== 'YES' && deterministic !== 'NO') ||
      (kind === 'PROCEDURE' ? returnType !== null : !catalogueText(returnType)))
    throw fail('PROTOCOL_ERROR','Invalid MySQL stored routine catalogue row');
  return {schema, name, kind, returnType: returnType as string | null, securityType, deterministic: deterministic === 'YES'};
}

/** List visible stored procedures and functions in the exact schema, without routine bodies. */
export async function listMysqlRoutines(
  session: RelationalSession | PooledRelationalSession,
  schema: string,
  options: MysqlSchemaPageOptions = {}
): Promise<MysqlRoutinePage> {
  const {rows, limit, offset} = await readMysqlCatalogue(session, [schema], options, ROUTINE_LIST_SQL);
  const routines: MysqlRoutine[] = [];
  const identities = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 6)
      throw fail('PROTOCOL_ERROR','Invalid MySQL stored routine catalogue row');
    const routine = decodeRoutine(row, schema);
    const identity = JSON.stringify([routine.kind, routine.name]);
    if (identities.has(identity)) throw fail('PROTOCOL_ERROR','Duplicate MySQL stored routine');
    identities.add(identity);
    routines.push(Object.freeze(routine));
  }
  return Object.freeze({
    routines: Object.freeze(routines.slice(0, limit)),
    nextOffset: catalogueNextOffset(routines.length, limit, offset)
  });
}

/** Read one visible routine and its body, subject to the server's privilege checks. */
export async function getMysqlRoutineDefinition(
  session: RelationalSession | PooledRelationalSession,
  schema: string,
  name: string,
  kind: MysqlRoutineKind,
  options: OperationOptions = {}
): Promise<MysqlRoutineDefinition | null> {
  if (kind !== 'PROCEDURE' && kind !== 'FUNCTION')
    throw fail('INVALID_INPUT','Invalid MySQL stored routine kind');
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw fail('INVALID_INPUT','Invalid MySQL routine definition options');
  const {rows} = await readMysqlCatalogue(session, [schema, name, kind], {...options, limit: 1, offset: 0}, ROUTINE_BODY_SQL);
  if (!rows.length) return null;
  const row = rows[0];
  if (rows.length !== 1 || !Array.isArray(row) || row.length !== 8)
    throw fail('PROTOCOL_ERROR','Invalid MySQL stored routine definition result');
  const routine = decodeRoutine(row, schema);
  if (routine.name !== name || routine.kind !== kind)
    throw fail('PROTOCOL_ERROR','Unexpected MySQL stored routine identity');
  const rawBody = row[6];
  const rawLength = row[7];
  if (rawLength === null && rawBody === null) return Object.freeze({...routine, body: null});
  const length = typeof rawLength === 'bigint' ? Number(rawLength) : rawLength;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0)
    throw fail('PROTOCOL_ERROR','Invalid MySQL stored routine body length');
  if (length > MAX_ROUTINE_BODY_BYTES)
    throw fail('RESOURCE_LIMIT','MySQL stored routine body exceeds the discovery limit');
  if (!Buffer.isBuffer(rawBody) || rawBody.length !== length)
    throw fail('PROTOCOL_ERROR','Invalid MySQL stored routine body');
  const body = decodeCatalogueUtf8(rawBody);
  return Object.freeze({...routine, body});
}

export interface MysqlRoutineParameter {
  readonly schema: string;
  readonly routineName: string;
  readonly kind: MysqlRoutineKind;
  /** MySQL reports position zero for a function return. */
  readonly ordinalPosition: number;
  readonly name: string | null;
  readonly mode: 'IN' | 'OUT' | 'INOUT' | 'RETURN';
  readonly dataType: string;
  readonly parameterType: string;
  readonly characterSet: string | null;
  readonly collation: string | null;
}

export interface MysqlRoutineParameterPage {
  readonly parameters: readonly MysqlRoutineParameter[];
  readonly nextOffset: number | null;
}

const ROUTINE_PARAMETER_FIELDS = [
  ...['SPECIFIC_SCHEMA', 'SPECIFIC_NAME', 'ROUTINE_TYPE'].map(catalogueUtf8Field),
  'ORDINAL_POSITION',
  ...['PARAMETER_MODE', 'PARAMETER_NAME', 'DATA_TYPE', 'DTD_IDENTIFIER',
    'CHARACTER_SET_NAME', 'COLLATION_NAME'].map(catalogueUtf8Field)
].join(', ');
const ROUTINE_PARAMETERS_SQL = 'SELECT ' + ROUTINE_PARAMETER_FIELDS +
  ' FROM INFORMATION_SCHEMA.PARAMETERS WHERE CAST(SPECIFIC_SCHEMA AS BINARY)=CAST(? AS BINARY)' +
  ' AND CAST(SPECIFIC_NAME AS BINARY)=CAST(? AS BINARY) AND ROUTINE_TYPE=?' +
  ' ORDER BY ORDINAL_POSITION LIMIT ? OFFSET ?';

/** List visible declared parameters of one exact routine, in ordinal order. */
export async function listMysqlRoutineParameters(
  session: RelationalSession | PooledRelationalSession,
  schema: string,
  routineName: string,
  kind: MysqlRoutineKind,
  options: MysqlSchemaPageOptions = {}
): Promise<MysqlRoutineParameterPage> {
  if (kind !== 'PROCEDURE' && kind !== 'FUNCTION')
    throw fail('INVALID_INPUT','Invalid MySQL stored routine kind');

  const {rows, limit, offset} = await readMysqlCatalogue(
    session, [schema, routineName, kind], options, ROUTINE_PARAMETERS_SQL
  );
  const parameters: MysqlRoutineParameter[] = [];
  let previousPosition = -1;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 10)
      throw fail('PROTOCOL_ERROR','Invalid MySQL stored routine parameter row');
    const [owner, routine, reportedKind] = row.slice(0, 3).map(decodeCatalogueUtf8);
    const [rawMode, name, dataType, parameterType, characterSet, collation] =
      row.slice(4).map(decodeCatalogueUtf8);
    const position = typeof row[3] === 'bigint' ? Number(row[3]) : row[3];

    if (owner !== schema || routine !== routineName || reportedKind !== kind ||
        typeof position !== 'number' || !Number.isSafeInteger(position) ||
        position <= previousPosition || !catalogueText(dataType) || !catalogueText(parameterType) ||
        (characterSet !== null && !catalogueText(characterSet)) ||
        (collation !== null && !catalogueText(collation)))
      throw fail('PROTOCOL_ERROR','Invalid MySQL stored routine parameter row');

    let mode: MysqlRoutineParameter['mode'];
    if (position === 0 && kind === 'FUNCTION' && rawMode === null && name === null) {
      mode = 'RETURN';
    } else if (position > 0 && catalogueText(name) &&
        (rawMode === 'IN' || rawMode === 'OUT' || rawMode === 'INOUT')) {
      mode = rawMode;
    } else {
      throw fail('PROTOCOL_ERROR','Invalid MySQL stored routine parameter mode');
    }

    previousPosition = position;
    parameters.push(Object.freeze({
      schema, routineName, kind, ordinalPosition: position, name, mode,
      dataType, parameterType, characterSet, collation
    }));
  }
  return Object.freeze({
    parameters: Object.freeze(parameters.slice(0, limit)),
    nextOffset: catalogueNextOffset(parameters.length, limit, offset)
  });
}

/** One trigger and its declared activation order for an event and timing. */
export interface MysqlTrigger {
  readonly schema: string;
  readonly name: string;
  readonly tableSchema: string;
  readonly tableName: string;
  readonly event: 'INSERT' | 'UPDATE' | 'DELETE';
  readonly timing: 'BEFORE' | 'AFTER';
  readonly actionOrder: number;
}

export interface MysqlTriggerPage {
  readonly triggers: readonly MysqlTrigger[];
  readonly nextOffset: number | null;
}

const TRIGGER_FIELDS = [
  ...['TRIGGER_SCHEMA', 'TRIGGER_NAME', 'EVENT_OBJECT_SCHEMA', 'EVENT_OBJECT_TABLE',
    'EVENT_MANIPULATION', 'ACTION_TIMING'].map(catalogueUtf8Field),
  'ACTION_ORDER'
].join(', ');
const TRIGGERS_SQL = 'SELECT ' + TRIGGER_FIELDS +
  ' FROM INFORMATION_SCHEMA.TRIGGERS WHERE CAST(TRIGGER_SCHEMA AS BINARY)=CAST(? AS BINARY)' +
  ' ORDER BY CAST(TRIGGER_NAME AS BINARY) LIMIT ? OFFSET ?';

/** List visible trigger declarations for the exact schema, in binary name order. */
export async function listMysqlTriggers(
  session: RelationalSession | PooledRelationalSession,
  schema: string,
  options: MysqlSchemaPageOptions = {}
): Promise<MysqlTriggerPage> {
  const {rows, limit, offset} = await readMysqlCatalogue(session, [schema], options, TRIGGERS_SQL);
  const triggers: MysqlTrigger[] = [];
  const names = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 7)
      throw fail('PROTOCOL_ERROR','Invalid MySQL trigger catalogue row');
    const [owner, name, tableSchema, tableName, event, timing] =
      row.slice(0, 6).map(decodeCatalogueUtf8);
    const actionOrder = positiveCatalogueInteger(row[6]);
    if (owner !== schema || !catalogueText(name) || names.has(name) ||
        !catalogueText(tableSchema) || !catalogueText(tableName) ||
        (event !== 'INSERT' && event !== 'UPDATE' && event !== 'DELETE') ||
        (timing !== 'BEFORE' && timing !== 'AFTER') || actionOrder === null)
      throw fail('PROTOCOL_ERROR','Invalid MySQL trigger catalogue row');

    names.add(name);
    triggers.push(Object.freeze({schema, name, tableSchema, tableName, event, timing, actionOrder}));
  }
  return Object.freeze({
    triggers: Object.freeze(triggers.slice(0, limit)),
    nextOffset: catalogueNextOffset(triggers.length, limit, offset)
  });
}

/** MySQL's schedule timestamps are wall-clock strings in the event's time zone. */
export type MysqlEventSchedule =
  | {readonly kind: 'ONE TIME'; readonly executeAt: string}
  | {readonly kind: 'RECURRING'; readonly intervalValue: string; readonly intervalField: string;
     readonly starts: string | null; readonly ends: string | null};

export interface MysqlEvent {
  readonly schema: string;
  readonly name: string;
  readonly timeZone: string;
  readonly status: 'ENABLED' | 'DISABLED' | 'REPLICA_SIDE_DISABLED';
  readonly onCompletion: 'PRESERVE' | 'NOT PRESERVE';
  readonly schedule: MysqlEventSchedule;
}

export interface MysqlEventPage {
  readonly events: readonly MysqlEvent[];
  readonly nextOffset: number | null;
}

const EVENT_FIELDS = [
  'EVENT_SCHEMA', 'EVENT_NAME', 'TIME_ZONE', 'EVENT_TYPE', 'EXECUTE_AT',
  'INTERVAL_VALUE', 'INTERVAL_FIELD', 'STARTS', 'ENDS', 'STATUS', 'ON_COMPLETION'
].map(catalogueUtf8Field).join(', ');
const EVENTS_SQL = 'SELECT ' + EVENT_FIELDS +
  ' FROM INFORMATION_SCHEMA.EVENTS WHERE CAST(EVENT_SCHEMA AS BINARY)=CAST(? AS BINARY)' +
  ' ORDER BY CAST(EVENT_NAME AS BINARY) LIMIT ? OFFSET ?';

function eventTimestamp(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value);
}

/** List caller-visible scheduled events for one exact schema. */
export async function listMysqlEvents(
  session: RelationalSession | PooledRelationalSession,
  schema: string,
  options: MysqlSchemaPageOptions = {}
): Promise<MysqlEventPage> {
  const {rows, limit, offset} = await readMysqlCatalogue(session, [schema], options, EVENTS_SQL);
  const events: MysqlEvent[] = [];
  const names = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 11)
      throw fail('PROTOCOL_ERROR','Invalid MySQL event catalogue row');
    const [owner, name, timeZone, kind, executeAt, intervalValue, intervalField,
      starts, ends, rawStatus, onCompletion] = row.map(decodeCatalogueUtf8);
    const status = rawStatus === 'SLAVESIDE_DISABLED' ? 'REPLICA_SIDE_DISABLED' : rawStatus;
    if (owner !== schema || !catalogueText(name) || names.has(name) || !catalogueText(timeZone) ||
        (status !== 'ENABLED' && status !== 'DISABLED' && status !== 'REPLICA_SIDE_DISABLED') ||
        (onCompletion !== 'PRESERVE' && onCompletion !== 'NOT PRESERVE'))
      throw fail('PROTOCOL_ERROR','Invalid MySQL event catalogue row');

    let schedule: MysqlEventSchedule;
    if (kind === 'ONE TIME' && executeAt !== null && eventTimestamp(executeAt) &&
        intervalValue === null && intervalField === null && starts === null && ends === null) {
      schedule = {kind, executeAt};
    } else if (kind === 'RECURRING' && executeAt === null &&
        catalogueText(intervalValue) && catalogueText(intervalField) &&
        (starts === null || eventTimestamp(starts)) && (ends === null || eventTimestamp(ends))) {
      schedule = {kind, intervalValue, intervalField, starts, ends};
    } else {
      throw fail('PROTOCOL_ERROR','Invalid MySQL event schedule');
    }

    names.add(name);
    events.push(Object.freeze({schema, name, timeZone, status, onCompletion, schedule: Object.freeze(schedule)}));
  }
  return Object.freeze({
    events: Object.freeze(events.slice(0, limit)),
    nextOffset: catalogueNextOffset(events.length, limit, offset)
  });
}

/** One partition, or one subpartition of a table with composite partitioning. */
export interface MysqlPartition {
  readonly schema: string;
  readonly table: string;
  readonly name: string;
  readonly ordinalPosition: number;
  readonly method: string;
  readonly expression: string | null;
  readonly description: string | null;
  readonly subpartition: {
    readonly name: string;
    readonly ordinalPosition: number;
    readonly method: string;
    readonly expression: string | null;
  } | null;
}

export interface MysqlPartitionPage {
  readonly partitions: readonly MysqlPartition[];
  readonly nextOffset: number | null;
}

const PARTITION_FIELDS = [
  ...['TABLE_SCHEMA', 'TABLE_NAME', 'PARTITION_NAME', 'PARTITION_METHOD',
    'PARTITION_EXPRESSION', 'PARTITION_DESCRIPTION', 'SUBPARTITION_NAME',
    'SUBPARTITION_METHOD', 'SUBPARTITION_EXPRESSION'].map(catalogueUtf8Field),
  'PARTITION_ORDINAL_POSITION', 'SUBPARTITION_ORDINAL_POSITION'
].join(', ');
const PARTITIONS_SQL = 'SELECT ' + PARTITION_FIELDS +
  ' FROM INFORMATION_SCHEMA.PARTITIONS WHERE CAST(TABLE_SCHEMA AS BINARY)=CAST(? AS BINARY)' +
  ' AND CAST(TABLE_NAME AS BINARY)=CAST(? AS BINARY) AND PARTITION_NAME IS NOT NULL' +
  ' ORDER BY PARTITION_ORDINAL_POSITION, SUBPARTITION_ORDINAL_POSITION LIMIT ? OFFSET ?';

/** List visible partition declarations for one exact persistent table. */
export async function listMysqlPartitions(
  session: RelationalSession | PooledRelationalSession,
  schema: string,
  table: string,
  options: MysqlSchemaPageOptions = {}
): Promise<MysqlPartitionPage> {
  const {rows, limit, offset} = await readMysqlTableCatalogue(session, schema, table, options, PARTITIONS_SQL);
  const partitions: MysqlPartition[] = [];
  let previousPosition = 0;
  let previousName: string | undefined;
  let previousSubposition = 0;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 11)
      throw fail('PROTOCOL_ERROR','Invalid MySQL partition catalogue row');
    const [owner, object, name, method, expression, description, subname, submethod, subexpression] =
      row.slice(0, 9).map(decodeCatalogueUtf8);
    const position = positiveCatalogueInteger(row[9]);
    const subposition = positiveCatalogueInteger(row[10]);
    if (owner !== schema || object !== table || !catalogueText(name) || !catalogueText(method) ||
        position === null || position < previousPosition)
      throw fail('PROTOCOL_ERROR','Invalid MySQL partition catalogue row');

    let subpartition: MysqlPartition['subpartition'];
    if (subname === null && submethod === null && subexpression === null && row[10] === null) {
      subpartition = null;
    } else if (catalogueText(subname) && catalogueText(submethod) && subposition !== null) {
      subpartition = Object.freeze({name: subname, ordinalPosition: subposition,
        method: submethod, expression: subexpression});
    } else {
      throw fail('PROTOCOL_ERROR','Invalid MySQL subpartition catalogue row');
    }

    if (position === previousPosition && (name !== previousName || previousSubposition === 0 ||
        !subpartition || subpartition.ordinalPosition <= previousSubposition))
      throw fail('PROTOCOL_ERROR','Invalid MySQL partition catalogue order');
    previousPosition = position;
    previousName = name;
    previousSubposition = subpartition?.ordinalPosition ?? 0;
    partitions.push(Object.freeze({schema, table, name, method, ordinalPosition: position,
      expression, description, subpartition}));
  }
  return Object.freeze({
    partitions: Object.freeze(partitions.slice(0, limit)),
    nextOffset: catalogueNextOffset(partitions.length, limit, offset)
  });
}

export interface MysqlStorageEngine {
  readonly name: string;
  readonly support: 'DEFAULT' | 'YES' | 'NO' | 'DISABLED';
  readonly transactions: boolean | null;
  readonly xa: boolean | null;
  readonly savepoints: boolean | null;
}

export interface MysqlStorageEnginePage {
  readonly engines: readonly MysqlStorageEngine[];
  readonly nextOffset: number | null;
}

const ENGINES_SQL = 'SELECT ' +
  ['ENGINE', 'SUPPORT', 'TRANSACTIONS', 'XA', 'SAVEPOINTS'].map(catalogueUtf8Field).join(', ') +
  ' FROM INFORMATION_SCHEMA.ENGINES ORDER BY CAST(ENGINE AS BINARY) LIMIT ? OFFSET ?';

function engineCapability(value: string | null): boolean | null {
  if (value === 'YES') return true;
  if (value === 'NO') return false;
  if (value === null) return null;
  throw fail('PROTOCOL_ERROR','Invalid MySQL storage engine capability');
}

/** Inventory MySQL storage engines and the capabilities the server advertises. */
export async function listMysqlStorageEngines(
  session: RelationalSession | PooledRelationalSession,
  options: MysqlSchemaPageOptions = {}
): Promise<MysqlStorageEnginePage> {
  const {rows, limit, offset} = await readMysqlCatalogue(session, [], options, ENGINES_SQL);
  const engines: MysqlStorageEngine[] = [];
  const names = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 5)
      throw fail('PROTOCOL_ERROR','Invalid MySQL storage engine catalogue row');
    const [name, support, transactions, xa, savepoints] = row.map(decodeCatalogueUtf8);
    if (!catalogueText(name) || names.has(name) ||
        (support !== 'DEFAULT' && support !== 'YES' && support !== 'NO' && support !== 'DISABLED'))
      throw fail('PROTOCOL_ERROR','Invalid MySQL storage engine catalogue row');
    names.add(name);
    engines.push(Object.freeze({name, support, transactions: engineCapability(transactions),
      xa: engineCapability(xa), savepoints: engineCapability(savepoints)}));
  }
  return Object.freeze({
    engines: Object.freeze(engines.slice(0, limit)),
    nextOffset: catalogueNextOffset(engines.length, limit, offset)
  });
}

export interface MysqlInnoDbTablespace {
  readonly id: number;
  /** MySQL's logical tablespace name. */
  readonly name: string;
  readonly type: string;
  readonly rowFormat: string | null;
  readonly pageSizeBytes: number;
  /** Zero when the tablespace has no compressed row-format page size. */
  readonly compressedPageSizeBytes: number;
  readonly fileSizeBytes: bigint | null;
  readonly allocatedSizeBytes: bigint | null;
  readonly encrypted: boolean | null;
  readonly state: string | null;
}

export interface MysqlInnoDbTablespacePage {
  readonly tablespaces: readonly MysqlInnoDbTablespace[];
  readonly nextOffset: number | null;
}

const INNODB_TABLESPACES_SQL = 'SELECT SPACE, ' +
  ['NAME','SPACE_TYPE','ROW_FORMAT','ENCRYPTION','STATE'].map(catalogueUtf8Field).join(', ') +
  ', PAGE_SIZE, ZIP_PAGE_SIZE, FILE_SIZE, ALLOCATED_SIZE' +
  ' FROM INFORMATION_SCHEMA.INNODB_TABLESPACES ORDER BY SPACE LIMIT ? OFFSET ?';

function unsignedCatalogueBigint(value: unknown): bigint | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'bigint' && value >= 0n && value <= 0xffff_ffff_ffff_ffffn) return value;
  return undefined;
}

function tablespaceUnsigned(value: unknown): bigint {
  const number = unsignedCatalogueBigint(value);
  if (number === undefined) throw fail('PROTOCOL_ERROR','Invalid MySQL tablespace numeric metadata');
  return number;
}

function tablespaceUint32(value: unknown): number {
  const number = tablespaceUnsigned(value);
  if (number > 0xffff_ffffn) throw fail('PROTOCOL_ERROR','Invalid MySQL tablespace numeric metadata');
  return Number(number);
}

/** List native InnoDB tablespace metadata using the caller's PROCESS privilege. */
export async function listMysqlInnoDbTablespaces(
  session: RelationalSession | PooledRelationalSession,
  options: MysqlSchemaPageOptions = {}
): Promise<MysqlInnoDbTablespacePage> {
  const {rows, limit, offset} = await readMysqlCatalogue(session, [], options, INNODB_TABLESPACES_SQL);
  const tablespaces: MysqlInnoDbTablespace[] = [];
  let previousId = -1;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 10)
      throw fail('PROTOCOL_ERROR','Invalid MySQL InnoDB tablespace row');

    const id = tablespaceUint32(row[0]);
    const [name, type, rowFormat, encryption, state] = row.slice(1, 6).map(decodeCatalogueUtf8);
    const pageSizeBytes = tablespaceUint32(row[6]);
    const compressedPageSizeBytes = tablespaceUint32(row[7]);
    if (id <= previousId || !catalogueText(name) || !catalogueText(type) || pageSizeBytes === 0 ||
        (rowFormat !== null && !catalogueText(rowFormat)) || (state !== null && !catalogueText(state)) ||
        (encryption !== null && encryption !== 'Y' && encryption !== 'N'))
      throw fail('PROTOCOL_ERROR','Invalid MySQL InnoDB tablespace row');

    previousId = id;
    tablespaces.push(Object.freeze({
      id, name, type, rowFormat, pageSizeBytes, compressedPageSizeBytes,
      fileSizeBytes: row[8] === null ? null : tablespaceUnsigned(row[8]),
      allocatedSizeBytes: row[9] === null ? null : tablespaceUnsigned(row[9]),
      encrypted: encryption === null ? null : encryption === 'Y', state
    }));
  }
  return Object.freeze({
    tablespaces: Object.freeze(tablespaces.slice(0, limit)),
    nextOffset: catalogueNextOffset(tablespaces.length, limit, offset)
  });
}

export interface MysqlInnoDbTableStorage {
  readonly tableId: bigint;
  /** InnoDB dictionary name, including any filename encoding and partition markers. */
  readonly dictionaryName: string;
  readonly tablespaceId: number;
  /** Logical tablespace name when exposed by INNODB_TABLESPACES. */
  readonly tablespaceName: string | null;
  readonly rowFormat: string | null;
}

export interface MysqlInnoDbTableStoragePage {
  readonly entries: readonly MysqlInnoDbTableStorage[];
  readonly nextOffset: number | null;
}

const INNODB_TABLE_STORAGE_SQL = 'SELECT t.TABLE_ID, t.SPACE, ' +
  ['t.NAME','s.NAME','t.ROW_FORMAT'].map(catalogueUtf8Field).join(', ') +
  ' FROM INFORMATION_SCHEMA.INNODB_TABLES t' +
  ' LEFT JOIN INFORMATION_SCHEMA.INNODB_TABLESPACES s ON s.SPACE=t.SPACE' +
  ' ORDER BY t.TABLE_ID LIMIT ? OFFSET ?';

/** List native InnoDB dictionary table and partition storage using PROCESS. */
export async function listMysqlInnoDbTableStorage(
  session: RelationalSession | PooledRelationalSession,
  options: MysqlSchemaPageOptions = {}
): Promise<MysqlInnoDbTableStoragePage> {
  const {rows, limit, offset} = await readMysqlCatalogue(session, [], options, INNODB_TABLE_STORAGE_SQL);
  const entries: MysqlInnoDbTableStorage[] = [];
  let previousId = -1n;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 5)
      throw fail('PROTOCOL_ERROR','Invalid MySQL InnoDB table storage row');
    const tableId = tablespaceUnsigned(row[0]);
    const tablespaceId = tablespaceUint32(row[1]);
    const [dictionaryName, tablespaceName, rowFormat] = row.slice(2).map(decodeCatalogueUtf8);
    if (tableId <= previousId || !catalogueText(dictionaryName) ||
        (tablespaceName !== null && !catalogueText(tablespaceName)) ||
        (rowFormat !== null && !catalogueText(rowFormat)))
      throw fail('PROTOCOL_ERROR','Invalid MySQL InnoDB table storage row');
    previousId = tableId;
    entries.push(Object.freeze({tableId, dictionaryName, tablespaceId, tablespaceName, rowFormat}));
  }
  return Object.freeze({entries: Object.freeze(entries.slice(0, limit)),
    nextOffset: catalogueNextOffset(entries.length, limit, offset)});
}

export interface MysqlAccountIdentity {
  /** Account name and client host reported by USER(). */
  readonly clientAccount: string;
  /** Account that MySQL applies to this session's privilege checks. */
  readonly effectiveAccount: string;
  /** Authenticating account when MySQL has proxied the session. */
  readonly proxyAccount: string | null;
  /** The server's CURRENT_ROLE() text. Use listMysqlRoles for structured roles. */
  readonly activeRoleText: string;
}

const ACCOUNT_IDENTITY_SQL = 'SELECT ' +
  ['USER()', 'CURRENT_USER()', '@@session.proxy_user', 'CURRENT_ROLE()'].map(catalogueUtf8Field).join(', ');

/** Observe the identity of the caller's actual MySQL session. */
export async function readMysqlAccountIdentity(
  session: RelationalSession | PooledRelationalSession,
  options: OperationOptions = {}
): Promise<MysqlAccountIdentity> {
  if (session?.info?.engine !== 'mysql')
    throw fail('UNSUPPORTED_ENGINE','Account identity discovery requires a MySQL session');
  const result = await session.query(ACCOUNT_IDENTITY_SQL, [], options);
  const row = result.rowValues?.[0];
  if (result.rowValues?.length !== 1 || !Array.isArray(row) || row.length !== 4)
    throw fail('PROTOCOL_ERROR','Invalid MySQL account identity result');
  const [clientAccount, effectiveAccount, proxyAccount, activeRoleText] = row.map(decodeCatalogueUtf8);
  if (!catalogueText(clientAccount) || !catalogueText(effectiveAccount) || !catalogueText(activeRoleText) ||
      (proxyAccount !== null && !catalogueText(proxyAccount)))
    throw fail('PROTOCOL_ERROR','Invalid MySQL account identity result');
  return Object.freeze({clientAccount, effectiveAccount, proxyAccount, activeRoleText});
}

export type MysqlRoleScope = 'active' | 'applicable';

export interface MysqlRole {
  readonly name: string;
  readonly host: string;
  readonly isDefault: boolean | null;
  readonly isMandatory: boolean;
  /** MySQL reports grant-route details for applicable roles. */
  readonly grant: {
    readonly grantee: string | null;
    readonly granteeHost: string | null;
    readonly grantable: boolean;
  } | null;
}

export interface MysqlRolePage {
  readonly roles: readonly MysqlRole[];
  readonly nextOffset: number | null;
}

const ROLE_FIELDS = ['ROLE_NAME','ROLE_HOST','IS_DEFAULT','IS_MANDATORY']
  .map(catalogueUtf8Field).join(', ');
const ROLE_ORDER = ' ORDER BY CAST(ROLE_NAME AS BINARY), CAST(ROLE_HOST AS BINARY)';
const ACTIVE_ROLES_SQL = 'SELECT ' + ROLE_FIELDS +
  ' FROM INFORMATION_SCHEMA.ENABLED_ROLES' + ROLE_ORDER + ' LIMIT ? OFFSET ?';
const APPLICABLE_ROLES_SQL = 'SELECT ' + ROLE_FIELDS + ', ' +
  ['GRANTEE','GRANTEE_HOST','IS_GRANTABLE'].map(catalogueUtf8Field).join(', ') +
  ' FROM INFORMATION_SCHEMA.APPLICABLE_ROLES' + ROLE_ORDER +
  ', CAST(GRANTEE AS BINARY), CAST(GRANTEE_HOST AS BINARY), IS_GRANTABLE LIMIT ? OFFSET ?';

/** Read roles currently enabled or applicable to the MySQL caller. */
export async function listMysqlRoles(
  session: RelationalSession | PooledRelationalSession,
  scope: MysqlRoleScope,
  options: MysqlSchemaPageOptions = {}
): Promise<MysqlRolePage> {
  if (scope !== 'active' && scope !== 'applicable')
    throw fail('INVALID_INPUT','Invalid MySQL role discovery scope');
  const active = scope === 'active';
  const {rows, limit, offset} = await readMysqlCatalogue(session, [], options,
    active ? ACTIVE_ROLES_SQL : APPLICABLE_ROLES_SQL);
  const roles: MysqlRole[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== (active ? 4 : 7))
      throw fail('PROTOCOL_ERROR','Invalid MySQL role catalogue row');
    const [name, host, defaultFlag, mandatoryFlag, grantee, granteeHost, grantableFlag] =
      row.map(decodeCatalogueUtf8);
    if (name === null || host === null ||
        (defaultFlag !== 'YES' && defaultFlag !== 'NO' && defaultFlag !== null) ||
        (mandatoryFlag !== 'YES' && mandatoryFlag !== 'NO'))
      throw fail('PROTOCOL_ERROR','Invalid MySQL role catalogue row');
    let grant: MysqlRole['grant'] = null;
    if (!active) {
      if (grantableFlag !== 'YES' && grantableFlag !== 'NO')
        throw fail('PROTOCOL_ERROR','Invalid MySQL role grant catalogue row');
      grant = Object.freeze({grantee, granteeHost, grantable: grantableFlag === 'YES'});
    }
    roles.push(Object.freeze({name, host, isDefault: defaultFlag === null ? null : defaultFlag === 'YES',
      isMandatory: mandatoryFlag === 'YES', grant}));
  }
  return Object.freeze({
    roles: Object.freeze(roles.slice(0, limit)),
    nextOffset: catalogueNextOffset(roles.length, limit, offset)
  });
}

export interface MysqlCharacterSet {
  readonly name: string;
  readonly defaultCollation: string;
  readonly maxBytesPerCharacter: number;
}

export interface MysqlCharacterSetPage {
  readonly characterSets: readonly MysqlCharacterSet[];
  readonly nextOffset: number | null;
}

const CHARACTER_SETS_SQL = 'SELECT ' +
  ['CHARACTER_SET_NAME','DEFAULT_COLLATE_NAME'].map(catalogueUtf8Field).join(', ') + ', MAXLEN' +
  ' FROM INFORMATION_SCHEMA.CHARACTER_SETS ORDER BY CAST(CHARACTER_SET_NAME AS BINARY) LIMIT ? OFFSET ?';

export async function listMysqlCharacterSets(
  session: RelationalSession | PooledRelationalSession, options: MysqlSchemaPageOptions = {}
): Promise<MysqlCharacterSetPage> {
  const {rows, limit, offset} = await readMysqlCatalogue(session, [], options, CHARACTER_SETS_SQL);
  const characterSets: MysqlCharacterSet[] = [];
  const names = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 3)
      throw fail('PROTOCOL_ERROR','Invalid MySQL character set row');
    const name = decodeCatalogueUtf8(row[0]);
    const defaultCollation = decodeCatalogueUtf8(row[1]);
    const maxBytesPerCharacter = positiveCatalogueInteger(row[2]);
    if (!catalogueText(name) || names.has(name) || !catalogueText(defaultCollation) || maxBytesPerCharacter === null)
      throw fail('PROTOCOL_ERROR','Invalid MySQL character set row');
    names.add(name);
    characterSets.push(Object.freeze({name, defaultCollation, maxBytesPerCharacter}));
  }
  return Object.freeze({characterSets: Object.freeze(characterSets.slice(0, limit)),
    nextOffset: catalogueNextOffset(characterSets.length, limit, offset)});
}

export interface MysqlCollation {
  readonly name: string;
  readonly characterSet: string;
  readonly id: number;
  readonly isDefault: boolean;
  readonly compiled: boolean;
  readonly padAttribute: 'PAD SPACE' | 'NO PAD';
}

export interface MysqlCollationPage {
  readonly collations: readonly MysqlCollation[];
  readonly nextOffset: number | null;
}

export interface MysqlCollationOptions extends MysqlSchemaPageOptions {
  /** Exact MySQL character set name, when filtering the inventory. */
  readonly characterSet?: string;
}

const COLLATIONS_SELECT = 'SELECT ' +
  ['COLLATION_NAME','CHARACTER_SET_NAME','IS_DEFAULT','IS_COMPILED','PAD_ATTRIBUTE'].map(catalogueUtf8Field).join(', ') +
  ', ID FROM INFORMATION_SCHEMA.COLLATIONS';
const COLLATIONS_ORDER = ' ORDER BY CAST(COLLATION_NAME AS BINARY) LIMIT ? OFFSET ?';

function collationFlag(value: string | null): boolean {
  if (value === 'Yes') return true;
  if (value === '' || value === 'No') return false;
  throw fail('PROTOCOL_ERROR','Invalid MySQL collation flag');
}

export async function listMysqlCollations(
  session: RelationalSession | PooledRelationalSession, options: MysqlCollationOptions = {}
): Promise<MysqlCollationPage> {
  const filter = options?.characterSet;
  const names = filter === undefined ? [] : [filter];
  const scope = filter === undefined ? '' : ' WHERE CAST(CHARACTER_SET_NAME AS BINARY)=CAST(? AS BINARY)';
  const {rows, limit, offset} = await readMysqlCatalogue(session, names, options,
    COLLATIONS_SELECT + scope + COLLATIONS_ORDER);
  const collations: MysqlCollation[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 6)
      throw fail('PROTOCOL_ERROR','Invalid MySQL collation row');
    const [name, characterSet, defaultFlag, compiledFlag, padAttribute] = row.slice(0, 5).map(decodeCatalogueUtf8);
    const id = positiveCatalogueInteger(row[5]);
    if (!catalogueText(name) || seen.has(name) || !catalogueText(characterSet) ||
        (filter !== undefined && characterSet !== filter) || id === null ||
        (padAttribute !== 'PAD SPACE' && padAttribute !== 'NO PAD'))
      throw fail('PROTOCOL_ERROR','Invalid MySQL collation row');
    seen.add(name);
    collations.push(Object.freeze({name, characterSet, id, padAttribute,
      isDefault: collationFlag(defaultFlag), compiled: collationFlag(compiledFlag)}));
  }
  return Object.freeze({collations: Object.freeze(collations.slice(0, limit)),
    nextOffset: catalogueNextOffset(collations.length, limit, offset)});
}

export interface MysqlCharacterDefaults {
  readonly schema: string | null;
  readonly serverCharacterSet: string;
  readonly serverCollation: string;
  readonly databaseCharacterSet: string;
  readonly databaseCollation: string;
}

const CHARACTER_DEFAULTS_SQL = 'SELECT ' + [
  'DATABASE()', '@@global.character_set_server', '@@global.collation_server',
  '@@session.character_set_database', '@@session.collation_database'
].map(catalogueUtf8Field).join(', ');

export async function readMysqlCharacterDefaults(
  session: RelationalSession | PooledRelationalSession, options: OperationOptions = {}
): Promise<MysqlCharacterDefaults> {
  if (session?.info?.engine !== 'mysql')
    throw fail('UNSUPPORTED_ENGINE','Character default discovery requires a MySQL session');
  const result = await session.query(CHARACTER_DEFAULTS_SQL, [], options);
  const row = result.rowValues?.[0];
  if (result.rowValues?.length !== 1 || !Array.isArray(row) || row.length !== 5)
    throw fail('PROTOCOL_ERROR','Invalid MySQL character defaults result');
  const [schema, serverCharacterSet, serverCollation, databaseCharacterSet, databaseCollation] =
    row.map(decodeCatalogueUtf8);
  if ((schema !== null && !catalogueText(schema)) || !catalogueText(serverCharacterSet) ||
      !catalogueText(serverCollation) || !catalogueText(databaseCharacterSet) || !catalogueText(databaseCollation))
    throw fail('PROTOCOL_ERROR','Invalid MySQL character defaults result');
  return Object.freeze({schema, serverCharacterSet, serverCollation, databaseCharacterSet, databaseCollation});
}

export interface MysqlServerConfiguration {
  readonly lowerCaseTableNames: 0 | 1 | 2;
  readonly readOnly: boolean;
  readonly superReadOnly: boolean;
  readonly defaultStorageEngine: string;
  /** The server's session limit. The driver may impose a lower wire limit. */
  readonly sessionMaxAllowedPacketBytes: number;
  readonly sessionRequiresPrimaryKeys: boolean;
  readonly innodbFilePerTable: boolean;
}

const SERVER_CONFIGURATION_SQL = 'SELECT @@global.lower_case_table_names, @@global.read_only, '+
  '@@global.super_read_only, '+catalogueUtf8Field('@@global.default_storage_engine')+
  ', @@session.max_allowed_packet, @@session.sql_require_primary_key, @@global.innodb_file_per_table';

function configurationFlag(value: unknown): boolean {
  if (value === 0n || value === 0) return false;
  if (value === 1n || value === 1) return true;
  throw fail('PROTOCOL_ERROR','Invalid MySQL server configuration flag');
}

/** Read fixed, non-sensitive MySQL settings using the caller's native session. */
export async function readMysqlServerConfiguration(
  session: RelationalSession | PooledRelationalSession,
  options: OperationOptions = {}
): Promise<MysqlServerConfiguration> {
  if (session?.info?.engine !== 'mysql')
    throw fail('UNSUPPORTED_ENGINE','Server configuration discovery requires a MySQL session');
  const result = await session.query(SERVER_CONFIGURATION_SQL, [], options);
  const row = result.rowValues?.[0];
  if (result.rowValues?.length !== 1 || !Array.isArray(row) || row.length !== 7)
    throw fail('PROTOCOL_ERROR','Invalid MySQL server configuration result');
  const lowerCaseTableNames = row[0] === 0n || row[0] === 0 ? 0 : positiveCatalogueInteger(row[0]);
  const defaultStorageEngine = decodeCatalogueUtf8(row[3]);
  const sessionMaxAllowedPacketBytes = positiveCatalogueInteger(row[4]);
  if ((lowerCaseTableNames !== 0 && lowerCaseTableNames !== 1 && lowerCaseTableNames !== 2) ||
      !catalogueText(defaultStorageEngine) || sessionMaxAllowedPacketBytes === null ||
      sessionMaxAllowedPacketBytes > 1024 ** 3)
    throw fail('PROTOCOL_ERROR','Invalid MySQL server configuration result');
  return Object.freeze({
    lowerCaseTableNames, defaultStorageEngine, sessionMaxAllowedPacketBytes,
    readOnly: configurationFlag(row[1]), superReadOnly: configurationFlag(row[2]),
    sessionRequiresPrimaryKeys: configurationFlag(row[5]), innodbFilePerTable: configurationFlag(row[6])
  });
}

export interface MysqlView {
  readonly schema: string;
  readonly name: string;
  readonly checkOption: 'NONE' | 'LOCAL' | 'CASCADED';
  readonly securityType: 'DEFINER' | 'INVOKER';
  /** Server-reported view updatability. Grants and insertability are separate. */
  readonly updatable: boolean;
  readonly characterSetClient: string;
  readonly collationConnection: string;
}

export interface MysqlViewPage {
  readonly views: readonly MysqlView[];
  readonly nextOffset: number | null;
}

const VIEW_DECLARATION_FIELDS = [
  'TABLE_SCHEMA', 'TABLE_NAME', 'CHECK_OPTION', 'SECURITY_TYPE',
  'IS_UPDATABLE', 'CHARACTER_SET_CLIENT', 'COLLATION_CONNECTION'
].map(catalogueUtf8Field).join(', ');
const VIEW_DECLARATION_SQL = 'SELECT ' + VIEW_DECLARATION_FIELDS +
  ' FROM INFORMATION_SCHEMA.VIEWS WHERE CAST(TABLE_SCHEMA AS BINARY)=CAST(? AS BINARY)' +
  ' ORDER BY CAST(TABLE_NAME AS BINARY) LIMIT ? OFFSET ?';

/** List view declarations the authenticated MySQL session can see in an exact schema. */
export async function listMysqlViews(
  session: RelationalSession | PooledRelationalSession,
  schema: string,
  options: MysqlSchemaPageOptions = {}
): Promise<MysqlViewPage> {
  const {rows, limit, offset} = await readMysqlCatalogue(session, [schema], options, VIEW_DECLARATION_SQL);
  const views: MysqlView[] = [];
  const names = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 7)
      throw fail('PROTOCOL_ERROR','Invalid MySQL view declaration row');
    const [owner, name, checkOption, securityType, updatable, characterSetClient, collationConnection] =
      row.map(decodeCatalogueUtf8);
    if (owner !== schema || !catalogueText(name) ||
        (checkOption !== 'NONE' && checkOption !== 'LOCAL' && checkOption !== 'CASCADED') ||
        (securityType !== 'DEFINER' && securityType !== 'INVOKER') ||
        (updatable !== 'YES' && updatable !== 'NO') ||
        !catalogueText(characterSetClient) || !catalogueText(collationConnection))
      throw fail('PROTOCOL_ERROR','Invalid MySQL view declaration row');
    if (names.has(name)) throw fail('PROTOCOL_ERROR','Duplicate MySQL view declaration');
    names.add(name);
    views.push(Object.freeze({
      schema, name, checkOption, securityType, updatable: updatable === 'YES',
      characterSetClient, collationConnection
    }));
  }
  return Object.freeze({
    views: Object.freeze(views.slice(0, limit)),
    nextOffset: catalogueNextOffset(views.length, limit, offset)
  });
}

export interface MysqlViewDependency {
  readonly viewSchema: string;
  readonly viewName: string;
  readonly referencedSchema: string;
  readonly referencedName: string;
  /** The table usage view includes both base tables and nested views. */
  readonly referenceKind: 'table-or-view' | 'function';
}

export interface MysqlViewDependencyPage {
  readonly dependencies: readonly MysqlViewDependency[];
  readonly nextOffset: number | null;
}

function viewDependencyQuery(direction: MysqlDependencyDirection): string {
  const usage = [
    {source:'VIEW_TABLE_USAGE', view:['VIEW_SCHEMA','VIEW_NAME'], reference:['TABLE_SCHEMA','TABLE_NAME']},
    {source:'VIEW_ROUTINE_USAGE', view:['TABLE_SCHEMA','TABLE_NAME'], reference:['SPECIFIC_SCHEMA','SPECIFIC_NAME']}
  ];
  const names = ['viewSchema','viewName','referencedSchema','referencedName'];
  const queries = usage.map(({source,view,reference},kind) => {
    const fields = [...view,...reference].map((field,index) => catalogueUtf8Field(field)+' AS '+names[index]);
    const endpoint = direction === 'incoming' ? reference : view;
    const conditions = endpoint.map(field => 'CAST('+field+' AS BINARY)=CAST(? AS BINARY)');
    return 'SELECT '+fields.join(', ')+', '+kind+' AS referenceKind FROM INFORMATION_SCHEMA.'+
      source+' WHERE '+conditions.join(' AND ');
  });
  return queries.join(' UNION ALL ')+' ORDER BY '+names.join(', ')+', referenceKind LIMIT ? OFFSET ?';
}

const VIEW_DEPENDENCY_SQL = {
  incoming: viewDependencyQuery('incoming'),
  outgoing: viewDependencyQuery('outgoing')
};

/** Read direct table, view or stored function edges exposed by MySQL's caller-visible catalogue. */
export async function listMysqlViewDependencies(
  session: RelationalSession | PooledRelationalSession,
  schema: string,
  name: string,
  direction: MysqlDependencyDirection,
  options: MysqlSchemaPageOptions = {}
): Promise<MysqlViewDependencyPage> {
  if (direction !== 'incoming' && direction !== 'outgoing')
    throw fail('INVALID_INPUT','Invalid MySQL dependency direction');
  const {rows, limit, offset} = await readMysqlCatalogue(session, [schema,name,schema,name], options,
    VIEW_DEPENDENCY_SQL[direction]);
  const dependencies: MysqlViewDependency[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 5)
      throw fail('PROTOCOL_ERROR','Invalid MySQL view dependency row');
    const [viewSchema,viewName,referencedSchema,referencedName] = row.slice(0,4).map(decodeCatalogueUtf8);
    const kind = row[4];
    const referenceKind = kind === 0n || kind === 0 ? 'table-or-view' : kind === 1n || kind === 1 ? 'function' : null;
    if (!catalogueText(viewSchema) || !catalogueText(viewName) || !catalogueText(referencedSchema) ||
        !catalogueText(referencedName) || referenceKind === null)
      throw fail('PROTOCOL_ERROR','Invalid MySQL view dependency row');
    if (direction === 'incoming' ? referencedSchema !== schema || referencedName !== name :
        viewSchema !== schema || viewName !== name)
      throw fail('PROTOCOL_ERROR','Invalid MySQL view dependency endpoint');
    const key = JSON.stringify([viewSchema,viewName,referencedSchema,referencedName,referenceKind]);
    if (seen.has(key)) throw fail('PROTOCOL_ERROR','Duplicate MySQL view dependency');
    seen.add(key);
    dependencies.push(Object.freeze({viewSchema,viewName,referencedSchema,referencedName,referenceKind}));
  }
  return Object.freeze({dependencies:Object.freeze(dependencies.slice(0,limit)),
    nextOffset:catalogueNextOffset(dependencies.length,limit,offset)});
}
