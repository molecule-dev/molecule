# frozen_string_literal: true

require_relative 'remote_target'

module Molecule
  module Providers
    module DatabaseAlt
      # Engine-specific RemoteDb clients for PostgreSQL, MySQL, and SQLite.
      module RemoteClients
        DEFAULT_TIMEOUT_MS = 30_000
        DEFAULT_MAX_ROWS = 1_000
        DEFAULT_POOL_SIZE = 4
        RemoteDbError = RemoteCore::RemoteDbError
        Keywords = RemoteCore::Keywords
        Target = RemoteCore::Target

        # Shared connection/readonly guards and result truncation for all three engines.
        module CommonBehavior
          attr_reader :type

          def readonly? = @readonly
          alias readonly readonly?

          private

          def ensure_connected!
            return if @connected

            raise RemoteDbError.new('not-connected', 'RemoteDb has been disconnected')
          end

          def ensure_allowed!(sql)
            return unless @readonly && Keywords.mutating?(sql)

            raise RemoteDbError.new('readonly-violation',
                                    'RemoteDb opened in readonly mode rejected a mutating statement')
          end

          def cap_rows(all_rows, max_rows)
            truncated = all_rows.length > max_rows
            [truncated ? all_rows.first(max_rows) : all_rows, truncated]
          end

          def build_query_result(columns, rows, row_count, elapsed_ms, truncated)
            result = { columns:, rows:, rowCount: row_count, executionTimeMs: elapsed_ms }
            result[:truncated] = true if truncated
            result
          end

          def elapsed_since(start_time) = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round
        end

        # PostgreSQL catalog introspection queries.
        module PgSql
          SCHEMAS = <<~SQL
            SELECT nspname FROM pg_catalog.pg_namespace
            WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
              AND nspname NOT LIKE 'pg_temp_%' AND nspname NOT LIKE 'pg_toast_temp_%'
            ORDER BY nspname
          SQL
          TABLES = 'SELECT table_schema, table_name, table_type FROM information_schema.tables ' \
                   'WHERE table_schema = $1 ORDER BY table_name'
          EXISTS = 'SELECT COUNT(*)::text AS count FROM information_schema.tables ' \
                   'WHERE table_schema = $1 AND table_name = $2'
          COLS = 'SELECT column_name, data_type, is_nullable, column_default, character_maximum_length ' \
                 'FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ' \
                 'ORDER BY ordinal_position'
          PK = 'SELECT kcu.column_name FROM information_schema.table_constraints tc ' \
               'JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name ' \
               'AND kcu.table_schema = tc.table_schema WHERE tc.table_schema = $1 AND tc.table_name = $2 ' \
               "AND tc.constraint_type = 'PRIMARY KEY' ORDER BY kcu.ordinal_position"
          IDX = 'SELECT i.relname AS index_name, a.attname AS column_name, ix.indisunique AS is_unique, ' \
                'k.n AS ordinality FROM pg_class t JOIN pg_index ix ON ix.indrelid = t.oid ' \
                'JOIN pg_class i ON i.oid = ix.indexrelid JOIN pg_namespace n ON n.oid = t.relnamespace ' \
                'JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, n) ON TRUE ' \
                'JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum ' \
                'WHERE n.nspname = $1 AND t.relname = $2 ORDER BY i.relname, k.n'
          FK = 'SELECT tc.constraint_name, kcu.column_name, ccu.table_schema AS foreign_schema, ' \
               'ccu.table_name AS foreign_table, ccu.column_name AS foreign_column, kcu.ordinal_position ' \
               'FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ' \
               'ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema ' \
               'JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name ' \
               "AND ccu.table_schema = tc.table_schema WHERE tc.constraint_type = 'FOREIGN KEY' " \
               'AND tc.table_schema = $1 AND tc.table_name = $2 ORDER BY tc.constraint_name, kcu.ordinal_position'
        end

        # PostgreSQL query and schema formatting helpers.
        module PgHelpers
          private

          def format_pg_result(res, max_rows, start)
            rows, truncated = cap_rows(res[:rows] || [], max_rows)
            cols = map_pg_fields(res[:fields])
            count = res[:rowCount].is_a?(Numeric) ? res[:rowCount] : rows.length
            build_query_result(cols, rows, count, elapsed_since(start), truncated)
          end

          def map_pg_fields(fields)
            (fields || []).map do |f|
              item = { name: f[:name] || f['name'] }
              dt = f[:dataTypeID] || f['dataTypeID']
              item[:dataType] = dt.to_s unless dt.nil?
              item
            end
          end

          def release_quietly(client)
            client&.release
          rescue StandardError
            nil
          end

          def format_table_row(row)
            r = row.transform_keys(&:to_sym)
            { schema: r[:table_schema], name: r[:table_name], type: r[:table_type] == 'VIEW' ? 'view' : 'table' }
          end

          def verify_table_exists!(schema_name, table_name)
            row = @pool.query(PgSql::EXISTS, [schema_name, table_name])[:rows].first
            return if row && (row['count'] || row[:count]).to_i.positive?

            raise RemoteDbError.new('table-not-found', "Table not found: #{schema_name}.#{table_name}")
          end

          def fetch_columns(schema_name, table_name)
            pks = @pool.query(PgSql::PK, [schema_name, table_name])[:rows].to_set do |r|
              r['column_name'] || r[:column_name]
            end
            @pool.query(PgSql::COLS, [schema_name, table_name])[:rows].map { |r| format_column(r, pks) }
          end

          def format_column(row, pks)
            r = row.transform_keys(&:to_sym)
            dt = r[:character_maximum_length] ? "#{r[:data_type]}(#{r[:character_maximum_length]})" : r[:data_type]
            col = { name: r[:column_name], dataType: dt, nullable: r[:is_nullable] == 'YES',
                    primaryKey: pks.include?(r[:column_name]) }
            col[:defaultValue] = r[:column_default] unless r[:column_default].nil?
            col
          end
        end

        # PostgreSQL RemoteDb client backed by a pg.Pool-shaped pool.
        class PgClient
          include CommonBehavior
          include PgHelpers

          def initialize(pool, readonly)
            @pool = pool
            @readonly = readonly
            @type = 'postgresql'
            @connected = true
          end

          def run_query(sql, params = nil, opts = {})
            ensure_connected!
            ensure_allowed!(sql)
            execute_pg_query(sql, params, opts.transform_keys(&:to_sym))
          end

          def list_schemas
            ensure_connected!
            @pool.query(PgSql::SCHEMAS)[:rows].map { |r| { name: r['nspname'] || r[:nspname] } }
          end

          def list_tables(schema = nil)
            ensure_connected!
            @pool.query(PgSql::TABLES, [schema || 'public'])[:rows].map { |r| format_table_row(r) }
          end

          def describe_table(schema_name, table_name)
            ensure_connected!
            verify_table_exists!(schema_name, table_name)
            { schema: schema_name, name: table_name, columns: fetch_columns(schema_name, table_name),
              indexes: Target.collect_indexes(@pool.query(PgSql::IDX, [schema_name, table_name])[:rows]),
              foreignKeys: Target.collect_foreign_keys(@pool.query(PgSql::FK, [schema_name, table_name])[:rows]) }
          end

          def disconnect
            return nil unless @connected

            @connected = false
            @pool.end
          rescue StandardError
            nil
          end

          private

          def execute_pg_query(sql, params, opts)
            ctx = { timeout_ms: opts[:timeoutMs] || opts[:timeout_ms] || DEFAULT_TIMEOUT_MS,
                    max_rows: opts[:maxRows] || opts[:max_rows] || DEFAULT_MAX_ROWS,
                    start: Process.clock_gettime(Process::CLOCK_MONOTONIC) }
            client = @pool.connect
            run_on_client(client, sql, params, ctx)
          ensure
            release_quietly(client)
          end

          def run_on_client(client, sql, params, ctx)
            client.query("SET statement_timeout = #{[1, ctx[:timeout_ms].floor].max}")
            res = client.query(sql, params)
            format_pg_result(res, ctx[:max_rows], ctx[:start])
          rescue RemoteDbError
            raise
          rescue StandardError => e
            code = /timeout/i.match?(e.message) ? 'timeout' : 'query-failed'
            raise RemoteDbError.new(code, "Postgres query failed: #{e.message}")
          end
        end

        # MySQL catalog introspection queries.
        module MysqlSql
          SCHEMAS = 'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ' \
                    "WHERE SCHEMA_NAME NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys') " \
                    'ORDER BY SCHEMA_NAME'
          TABLES = 'SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES ' \
                   'WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME'
          EXISTS = 'SELECT COUNT(*) AS count FROM information_schema.TABLES ' \
                   'WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?'
          COLS = 'SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY ' \
                 'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ' \
                 'ORDER BY ORDINAL_POSITION'
          IDX = 'SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE, SEQ_IN_INDEX FROM information_schema.STATISTICS ' \
                'WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX'
          FK = 'SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, ' \
               'REFERENCED_COLUMN_NAME, ORDINAL_POSITION FROM information_schema.KEY_COLUMN_USAGE ' \
               'WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL ' \
               'ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION'
        end

        # MySQL query and schema formatting helpers.
        module MysqlHelpers
          private

          def query_raw(sql, params = nil)
            rows_or_pkt, fields = @pool.query(sql, params)
            if rows_or_pkt.is_a?(Array)
              { rows: rows_or_pkt, fields: fields || [], affected: rows_or_pkt.length, ok: false }
            else
              affected = rows_or_pkt[:affectedRows] || rows_or_pkt['affectedRows'] || 0
              { rows: [], fields: fields || [], affected:, ok: true }
            end
          end

          def format_mysql_result(raw, max_rows, start)
            rows, truncated = cap_rows(raw[:rows], max_rows)
            cols = map_mysql_fields(raw[:fields])
            build_query_result(cols, rows, raw[:ok] ? raw[:affected] : rows.length, elapsed_since(start), truncated)
          end

          def map_mysql_fields(fields)
            fields.map do |f|
              item = { name: f[:name] || f['name'] }
              ct = f[:columnType] || f['columnType']
              item[:dataType] = ct.to_s unless ct.nil?
              item
            end
          end

          def format_table(row)
            r = row.transform_keys(&:to_sym)
            { schema: r[:TABLE_SCHEMA], name: r[:TABLE_NAME], type: r[:TABLE_TYPE] == 'VIEW' ? 'view' : 'table' }
          end

          def verify_exists!(schema_name, table_name)
            row = query_raw(MysqlSql::EXISTS, [schema_name, table_name])[:rows].first
            return if row && (row['count'] || row[:count]).to_i.positive?

            raise RemoteDbError.new('table-not-found', "Table not found: #{schema_name}.#{table_name}")
          end

          def fetch_columns(schema_name, table_name)
            query_raw(MysqlSql::COLS, [schema_name, table_name])[:rows].map { |r| format_col(r) }
          end

          def format_col(row)
            r = row.transform_keys(&:to_sym)
            col = { name: r[:COLUMN_NAME], dataType: r[:COLUMN_TYPE], nullable: r[:IS_NULLABLE] == 'YES',
                    primaryKey: r[:COLUMN_KEY] == 'PRI' }
            col[:defaultValue] = r[:COLUMN_DEFAULT] unless r[:COLUMN_DEFAULT].nil?
            col
          end

          def fetch_indexes(schema_name, table_name)
            rows = query_raw(MysqlSql::IDX, [schema_name, table_name])[:rows].map do |row|
              r = row.transform_keys(&:to_sym)
              { index_name: r[:INDEX_NAME], column_name: r[:COLUMN_NAME], is_unique: r[:NON_UNIQUE].to_i.zero? }
            end
            Target.collect_indexes(rows)
          end

          def fetch_fks(schema_name, table_name)
            rows = query_raw(MysqlSql::FK, [schema_name, table_name])[:rows].map do |row|
              r = row.transform_keys(&:to_sym)
              { constraint_name: r[:CONSTRAINT_NAME], column_name: r[:COLUMN_NAME],
                foreign_schema: r[:REFERENCED_TABLE_SCHEMA], foreign_table: r[:REFERENCED_TABLE_NAME],
                foreign_column: r[:REFERENCED_COLUMN_NAME] }
            end
            Target.collect_foreign_keys(rows)
          end
        end

        # MySQL RemoteDb client backed by a mysql2-shaped pool.
        class MysqlClient
          include CommonBehavior
          include MysqlHelpers

          def initialize(pool, default_db, readonly)
            @pool = pool
            @default_db = default_db
            @readonly = readonly
            @type = 'mysql'
            @connected = true
          end

          def run_query(sql, params = nil, opts = {})
            ensure_connected!
            ensure_allowed!(sql)
            execute_mysql(sql, params, opts.transform_keys(&:to_sym))
          end

          def list_schemas
            ensure_connected!
            query_raw(MysqlSql::SCHEMAS)[:rows].map { |r| { name: r['SCHEMA_NAME'] || r[:SCHEMA_NAME] } }
          end

          def list_tables(schema = nil)
            ensure_connected!
            query_raw(MysqlSql::TABLES, [schema || @default_db])[:rows].map { |r| format_table(r) }
          end

          def describe_table(schema_name, table_name)
            ensure_connected!
            verify_exists!(schema_name, table_name)
            { schema: schema_name, name: table_name, columns: fetch_columns(schema_name, table_name),
              indexes: fetch_indexes(schema_name, table_name), foreignKeys: fetch_fks(schema_name, table_name) }
          end

          def disconnect
            return nil unless @connected

            @connected = false
            @pool.end
          rescue StandardError
            nil
          end

          private

          def execute_mysql(sql, params, opts)
            max_rows = opts[:maxRows] || opts[:max_rows] || DEFAULT_MAX_ROWS
            start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
            format_mysql_result(query_raw(sql, params), max_rows, start)
          rescue RemoteDbError
            raise
          rescue StandardError => e
            code = /timeout/i.match?(e.message) ? 'timeout' : 'query-failed'
            raise RemoteDbError.new(code, "MySQL query failed: #{e.message}")
          end
        end

        # SQLite schema introspection helpers.
        module SqliteHelpers
          private

          def format_table(row)
            name = (row['name'] || row[:name]).to_s
            type = (row['type'] || row[:type]) == 'view' ? 'view' : 'table'
            { schema: 'main', name:, type: }
          end

          def verify_exists!(table_name)
            sql = "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?"
            return unless run_query(sql, [table_name])[:rows].empty?

            raise RemoteDbError.new('table-not-found', "Table not found: main.#{table_name}")
          end

          def fetch_columns(table_name)
            run_query("PRAGMA table_info(#{Target.quote_identifier(table_name)})")[:rows].map { |r| format_col(r) }
          end

          def format_col(row)
            r = row.transform_keys(&:to_sym)
            col = { name: r[:name].to_s, dataType: r[:type].to_s,
                    nullable: r[:notnull].to_i.zero?, primaryKey: r[:pk].to_i.positive? }
            col[:defaultValue] = r[:dflt_value].to_s unless r[:dflt_value].nil?
            col
          end

          def fetch_indexes(table_name)
            rows = run_query("PRAGMA index_list(#{Target.quote_identifier(table_name)})")[:rows]
            rows.map { |row| format_index_row(row.transform_keys(&:to_sym)) }
          end

          def format_index_row(row)
            info = run_query("PRAGMA index_info(#{Target.quote_identifier(row[:name])})")[:rows]
            { name: row[:name].to_s, unique: row[:unique].to_i == 1,
              columns: info.map { |entry| (entry['name'] || entry[:name]).to_s } }
          end

          def fetch_fks(table_name)
            rows = run_query("PRAGMA foreign_key_list(#{Target.quote_identifier(table_name)})")[:rows]
            rows.each_with_object({}) { |row, map| append_fk_row(map, row.transform_keys(&:to_sym)) }.values
          end

          def append_fk_row(map, row)
            id = row[:id].to_s
            entry = (map[id] ||= { name: "fk_#{id}", columns: [], referencedTable: row[:table].to_s,
                                   referencedColumns: [] })
            entry[:columns] << row[:from].to_s
            entry[:referencedColumns] << row[:to].to_s
          end
        end

        # SQLite RemoteDb client backed by a better-sqlite3-shaped or sqlite3 gem handle.
        class SqliteClient
          include CommonBehavior
          include SqliteHelpers

          def initialize(db, readonly)
            @db = db
            @readonly = readonly
            @type = 'sqlite'
            @connected = true
          end

          def run_query(sql, params = [], opts = {})
            ensure_connected!
            ensure_allowed!(sql)
            execute_sqlite(sql, params || [], opts.transform_keys(&:to_sym))
          end

          def list_schemas
            ensure_connected!
            [{ name: 'main' }]
          end

          def list_tables(_schema = nil)
            ensure_connected!
            sql = "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name"
            rows = run_query(sql)[:rows]
            rows.reject { |r| (r['name'] || r[:name]).to_s.start_with?('sqlite_') }.map { |r| format_table(r) }
          end

          def describe_table(_schema_name, table_name)
            ensure_connected!
            verify_exists!(table_name)
            { schema: 'main', name: table_name, columns: fetch_columns(table_name),
              indexes: fetch_indexes(table_name), foreignKeys: fetch_fks(table_name) }
          end

          def disconnect
            return nil unless @connected

            @connected = false
            @db.close
          rescue StandardError
            nil
          end

          private

          def execute_sqlite(sql, params, opts)
            timeout_ms = opts[:timeoutMs] || opts[:timeout_ms] || DEFAULT_TIMEOUT_MS
            max_rows = opts[:maxRows] || opts[:max_rows] || DEFAULT_MAX_ROWS
            start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
            stmt = @db.prepare(sql)
            dispatch_stmt(stmt, params, timeout_ms, max_rows, start)
          rescue RemoteDbError
            raise
          rescue StandardError => e
            raise RemoteDbError.new('query-failed', "SQLite query failed: #{e.message}")
          end

          def dispatch_stmt(stmt, params, timeout_ms, max_rows, start)
            return run_reader(stmt, params, timeout_ms, max_rows, start) if stmt.reader

            run_writer(stmt, params, timeout_ms, start)
          end

          def run_reader(stmt, params, timeout_ms, max_rows, start)
            all_rows = stmt.all(*params)
            elapsed = check_timeout!(start, timeout_ms)
            rows, truncated = cap_rows(all_rows, max_rows)
            cols = stmt.columns.map { |c| c[:type] ? { name: c[:name], dataType: c[:type] } : { name: c[:name] } }
            build_query_result(cols, rows, rows.length, elapsed, truncated)
          end

          def run_writer(stmt, params, timeout_ms, start)
            info = stmt.run(*params)
            elapsed = check_timeout!(start, timeout_ms)
            changes = info[:changes].is_a?(Numeric) ? info[:changes] : 0
            { columns: [], rows: [], rowCount: changes, executionTimeMs: elapsed }
          end

          def check_timeout!(start, timeout_ms)
            elapsed = elapsed_since(start)
            return elapsed unless elapsed > timeout_ms

            raise RemoteDbError.new('timeout', "SQLite query exceeded #{timeout_ms}ms timeout (took #{elapsed}ms)")
          end
        end
      end
    end
  end
end
