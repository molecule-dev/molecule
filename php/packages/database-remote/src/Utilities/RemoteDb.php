<?php

declare(strict_types=1);

namespace Molecule\Utilities;

/**
 * Connected handle to a user-supplied remote database.
 *
 * @phpstan-type QueryColumn array{name:string,dataType?:string}
 * @phpstan-type QueryResult array{columns:list<QueryColumn>,rows:list<array<string,mixed>>,rowCount:int,executionTimeMs:int,truncated?:bool}
 * @phpstan-type ColumnSchema array{name:string,dataType:string,nullable:bool,primaryKey:bool,defaultValue?:string}
 * @phpstan-type IndexSchema array{name:string,columns:list<string>,unique:bool}
 * @phpstan-type ForeignKeySchema array{name:string,columns:list<string>,referencedSchema?:string,referencedTable:string,referencedColumns:list<string>}
 * @phpstan-type TableSchema array{schema:string,name:string,columns:list<ColumnSchema>,indexes:list<IndexSchema>,foreignKeys:list<ForeignKeySchema>}
 * @phpstan-type SchemaInfo array{name:string}
 * @phpstan-type TableInfo array{schema:string,name:string,type:'table'|'view'}
 */
interface RemoteDb
{
    public function type(): string;

    public function isReadonly(): bool;

    /** @return list<SchemaInfo> */
    public function listSchemas(): array;

    /** @return list<TableInfo> */
    public function listTables(?string $schema = null): array;

    /** @return TableSchema */
    public function describeTable(string $schemaName, string $tableName): array;

    /**
     * @param  list<mixed>  $params
     * @param  array{timeoutMs?:int,maxRows?:int}  $opts
     * @return QueryResult
     */
    public function runQuery(string $sql, array $params = [], array $opts = []): array;

    public function disconnect(): void;
}
