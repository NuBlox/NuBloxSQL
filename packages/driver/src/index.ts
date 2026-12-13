export {connectDatabase} from './core/connection.js';
export {DriverError} from './core/errors.js';
export {MysqlSession} from './vendors/mysql/adapter.js';
export type {BindValue,MysqlTarget,DatabaseTarget,MysqlColumn,QueryResult,SessionInfo,MysqlTlsInfo} from './core/contracts.js';
export type {RelationalSession,RelationalTransaction,RelationalPreparedStatement,RelationalCursor,RelationalCursorRow,CursorOptions,RelationalRowStream,RowStreamOptions,TransactionIsolationLevel,TransactionOptions} from './models/relational.js';

export type {OperationOptions} from './core/resources.js';

export {createDatabasePool} from './core/connection.js';
export type {DatabasePool,PoolAcquisitionOptions,PoolOptions,PoolStats,PooledRelationalSession} from './core/pooling.js';

export {listMysqlSchemas,listMysqlTables} from './vendors/mysql/catalogue.js';
export type {MysqlSchema,MysqlSchemaPageOptions,MysqlSchemaPage,MysqlTable,MysqlTablePage} from './vendors/mysql/catalogue.js';

export {getMysqlSpatialReferenceSystem,listMysqlColumns,listMysqlSpatialReferenceSystems} from './vendors/mysql/catalogue.js';
export type {MysqlDeclaredColumn,MysqlColumnPage,MysqlSpatialReferenceSystem,MysqlSpatialReferenceSystemPage} from './vendors/mysql/catalogue.js';

export {listMysqlIndexes} from './vendors/mysql/catalogue.js';
export type {MysqlIndexComponent,MysqlIndexPage} from './vendors/mysql/catalogue.js';

export {listMysqlKeys} from './vendors/mysql/catalogue.js';
export type {MysqlKeyComponent,MysqlKeyPage} from './vendors/mysql/catalogue.js';

export {listMysqlConstraints} from './vendors/mysql/catalogue.js';
export type {MysqlConstraint,MysqlConstraintType,MysqlConstraintPage,MysqlReferentialAction} from './vendors/mysql/catalogue.js';

export {listMysqlDependencies} from './vendors/mysql/catalogue.js';
export type {MysqlDependency,MysqlDependencyDirection,MysqlDependencyPage} from './vendors/mysql/catalogue.js';

export {mysqlSavepoint} from './vendors/mysql/transaction.js';
export type {MysqlSavepointAction} from './vendors/mysql/transaction.js';

export {readMysqlSessionCounters,readMysqlSessionState} from './vendors/mysql/session-state.js';
export type {MysqlSessionCounters,MysqlSessionState} from './vendors/mysql/session-state.js';
export {MysqlDecimal} from './vendors/mysql/decimal.js';
export {MysqlJson} from './vendors/mysql/json.js';
export {MysqlDate,MysqlDateTime,MysqlTime} from './vendors/mysql/temporal-bind.js';
export {insertMysqlRows} from './vendors/mysql/bulk-insert.js';
export type {MysqlInsertTarget} from './vendors/mysql/bulk-insert.js';

export {getMysqlRoutineDefinition,listMysqlRoutines,listMysqlRoutineParameters} from './vendors/mysql/catalogue.js';
export type {MysqlRoutine,MysqlRoutineDefinition,MysqlRoutineKind,MysqlRoutinePage,MysqlRoutineParameter,MysqlRoutineParameterPage} from './vendors/mysql/catalogue.js';

export {executeMysqlBatch,MysqlBatchError} from './vendors/mysql/batch.js';
export type {MysqlBatchOptions,MysqlBatchItem,MysqlBatchResult} from './vendors/mysql/batch.js';

export {listMysqlTriggers} from './vendors/mysql/catalogue.js';
export type {MysqlTrigger,MysqlTriggerPage} from './vendors/mysql/catalogue.js';

export {listMysqlEvents} from './vendors/mysql/catalogue.js';
export type {MysqlEvent,MysqlEventPage,MysqlEventSchedule} from './vendors/mysql/catalogue.js';

export {listMysqlPartitions} from './vendors/mysql/catalogue.js';
export type {MysqlPartition,MysqlPartitionPage} from './vendors/mysql/catalogue.js';

export {getMysqlObjectDefinition} from './vendors/mysql/definition.js';
export type {MysqlObjectIdentity,MysqlObjectDefinition} from './vendors/mysql/definition.js';

export {listMysqlStorageEngines} from './vendors/mysql/catalogue.js';
export type {MysqlStorageEngine,MysqlStorageEnginePage} from './vendors/mysql/catalogue.js';

export {listMysqlInnoDbTableStorage,listMysqlInnoDbTablespaces} from './vendors/mysql/catalogue.js';
export type {MysqlInnoDbTableStorage,MysqlInnoDbTableStoragePage,MysqlInnoDbTablespace,MysqlInnoDbTablespacePage} from './vendors/mysql/catalogue.js';

export {listMysqlRoles,readMysqlAccountIdentity} from './vendors/mysql/catalogue.js';
export type {MysqlAccountIdentity,MysqlRole,MysqlRolePage,MysqlRoleScope} from './vendors/mysql/catalogue.js';

export {readMysqlEffectiveGrants,readMysqlPrivilegeGrants} from './vendors/mysql/grants.js';

export {listMysqlCharacterSets,listMysqlCollations,readMysqlCharacterDefaults} from './vendors/mysql/catalogue.js';
export type {MysqlCharacterDefaults,MysqlCharacterSet,MysqlCharacterSetPage,MysqlCollation,MysqlCollationOptions,MysqlCollationPage} from './vendors/mysql/catalogue.js';

export type {MysqlPrivilegeGrant,MysqlPrivilegeScope} from './vendors/mysql/grants.js';

export {readMysqlServerConfiguration} from './vendors/mysql/catalogue.js';
export type {MysqlServerConfiguration} from './vendors/mysql/catalogue.js';

export {listMysqlViewDependencies,listMysqlViews} from './vendors/mysql/catalogue.js';
export type {MysqlView,MysqlViewDependency,MysqlViewDependencyPage,MysqlViewPage} from './vendors/mysql/catalogue.js';

export {MysqlLongData} from './vendors/mysql/long-data.js';

export {streamMysqlText} from './vendors/mysql/text-stream.js';
export {describeMysqlPreparedStatement,type MysqlPreparedStatementDescription} from './vendors/mysql/prepared.js';
export {readMysqlDiagnostics,type MysqlDiagnostic,type MysqlDiagnosticPage,type MysqlDiagnosticPageOptions} from './vendors/mysql/diagnostics.js';
export type {MysqlTextStreamEvent,MysqlTextStreamSummary,MysqlTextStreamVisitor} from './vendors/mysql/text-stream.js';
