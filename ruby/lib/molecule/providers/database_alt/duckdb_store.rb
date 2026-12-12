# frozen_string_literal: true

require 'json'
require 'securerandom'
require_relative '../../bond'
require_relative '../../database'
require_relative 'duckdb_dialect'
require_relative 'store_sql'

module Molecule
  module Providers
    module DatabaseAlt
      # Internal query, attribute, and JSON-column cache helpers for DuckdbStore.
      module DuckdbStoreHelpers
        MISSING_TABLE_RE = /does not exist|referenced table .* not found|no matching entry/i

        private

        def select_sql(table, opts, clause)
          fields = StoreSql.build_select_fields(opts[:select])
          order = StoreSql.build_order_by(opts[:orderBy])
          paging = StoreSql.build_limit_offset(opts)
          "SELECT #{fields} FROM \"#{table}\" #{clause} #{order} #{paging}".strip
        end

        def prepare_create_attrs(data)
          attrs = data.transform_keys(&:to_s)
          attrs = { 'id' => SecureRandom.uuid }.merge(attrs) if attrs['id'].nil?
          attrs.each_key { |key| StoreSql.assert_safe_identifier!(key) }
          attrs
        end

        def validated_attrs(data)
          attrs = data.transform_keys(&:to_s)
          attrs.each_key { |key| StoreSql.assert_safe_identifier!(key) }
          attrs
        end

        def noop_update_by_id(table, id)
          res = query_on(table, %(SELECT * FROM "#{table}" WHERE "id" = ? LIMIT 1), [id])
          { data: res[:rows].first, affected: res[:rows].length }
        end

        def query_on(table, sql, values = nil)
          result = run_annotated(table, sql, values)
          rows = DuckdbDialect.parse_json_columns(result[:rows], json_columns_for(table))
          { rows:, rowCount: result[:rowCount] }
        end

        def run_annotated(table, sql, values)
          @pool.query(sql, values)
        rescue StandardError => e
          if !e.frozen? && MISSING_TABLE_RE.match?(e.message) && !e.message.include?(%( (table "#{table}")))
            msg = %(#{e.message} (table "#{table}"))
            e.define_singleton_method(:message) { msg }
          end
          raise
        end

        def json_columns_for(table)
          cacheable = Database.active_transaction.nil?
          return @json_columns_cache[table] if cacheable && @json_columns_cache.key?(table)

          cols = fetch_json_columns(table)
          @json_columns_cache[table] = cols if cacheable
          cols
        end

        def fetch_json_columns(table)
          sql = "SELECT column_name FROM information_schema.columns WHERE table_name = ? AND data_type = 'JSON'"
          rows = @pool.query(sql, [table])[:rows]
          rows.to_set { |row| (row['column_name'] || row[:column_name]).to_s.downcase }
        rescue StandardError => e
          Bond.logger.warn('DuckDB: could not list JSON columns', { error: e, table: })
          Set.new
        end
      end

      # DuckDB / MotherDuck DataStore with JSON column introspection and table-scoped error hints.
      class DuckdbStore
        include DuckdbStoreHelpers

        def initialize(pool)
          @pool = pool
          @json_columns_cache = {}
        end

        def find_by_id(table, id)
          StoreSql.assert_safe_identifier!(table)
          query_on(table, %(SELECT * FROM "#{table}" WHERE "id" = ? LIMIT 1), [id])[:rows].first
        end

        def find_one(table, where)
          StoreSql.assert_safe_identifier!(table)
          Database::Guards.conditions(where, 'findOne')
          built = WhereBuilder.new.build(where)
          query_on(table, %(SELECT * FROM "#{table}" #{built[:clause]} LIMIT 1), built[:values])[:rows].first
        end

        def find_many(table, options = {})
          StoreSql.assert_safe_identifier!(table)
          Database::Guards.options(options)
          opts = options.transform_keys(&:to_sym)
          built = WhereBuilder.new.build(opts[:where])
          query_on(table, select_sql(table, opts, built[:clause]), built[:values])[:rows]
        end

        def count(table, where = nil)
          StoreSql.assert_safe_identifier!(table)
          Database::Guards.conditions(where, 'count') unless where.nil?
          built = WhereBuilder.new.build(where)
          row = query_on(table, %(SELECT COUNT(*) AS "count" FROM "#{table}" #{built[:clause]}), built[:values])[:rows]
          (row.first&.fetch('count', nil) || row.first&.fetch(:count, 0) || 0).to_i
        end

        def create(table, data)
          StoreSql.assert_safe_identifier!(table)
          attrs = prepare_create_attrs(data)
          cols = attrs.keys.map { |k| %("#{k}") }.join(', ')
          marks = Array.new(attrs.size, '?').join(', ')
          res = query_on(table, %(INSERT INTO "#{table}" (#{cols}) VALUES (#{marks}) RETURNING *), attrs.values)
          { data: res[:rows].first, affected: res[:rowCount] || 0 }
        end

        def update_by_id(table, id, data)
          StoreSql.assert_safe_identifier!(table)
          return noop_update_by_id(table, id) if data.empty?

          attrs = validated_attrs(data)
          sets = attrs.keys.map { |k| %("#{k}" = ?) }.join(', ')
          res = query_on(table, %(UPDATE "#{table}" SET #{sets} WHERE "id" = ? RETURNING *), attrs.values + [id])
          { data: res[:rows].first, affected: res[:rowCount] || 0 }
        end

        def update_many(table, where, data)
          StoreSql.check_non_empty_where!(where, 'update')
          StoreSql.assert_safe_identifier!(table)
          attrs = validated_attrs(data)
          sets = attrs.keys.map { |k| %("#{k}" = ?) }.join(', ')
          built = WhereBuilder.new.build(where)
          res = query_on(table, %(UPDATE "#{table}" SET #{sets} #{built[:clause]}), attrs.values + built[:values])
          { data: nil, affected: res[:rowCount] || 0 }
        end

        def delete_by_id(table, id)
          StoreSql.assert_safe_identifier!(table)
          res = query_on(table, %(DELETE FROM "#{table}" WHERE "id" = ?), [id])
          { data: nil, affected: res[:rowCount] || 0 }
        end

        def delete_many(table, where)
          StoreSql.check_non_empty_where!(where, 'delete')
          StoreSql.assert_safe_identifier!(table)
          built = WhereBuilder.new.build(where)
          res = query_on(table, %(DELETE FROM "#{table}" #{built[:clause]}), built[:values])
          { data: nil, affected: res[:rowCount] || 0 }
        end
      end

      # DuckDB / MotherDuck migration runner with PostgreSQL-dialect DDL translation.
      module DuckdbMigrator
        MIGRATION_LEDGER = '_molecule_migrations'
        IDEMPOTENT_RE = /\ACatalog Error: [A-Za-z ]+ with name "[^\n]+" already exists!(?:\z| — in: |\r?\n)/i
        BEGIN_RE = /\A(?:BEGIN(?:\s+(?:WORK|TRANSACTION))?|START\s+TRANSACTION)\z/i
        COMMIT_RE = /\A(?:COMMIT|END)(?:\s+(?:WORK|TRANSACTION))?\z/i
        TX_CMD_RE = /\A(?:BEGIN|START\s+TRANSACTION|END|COMMIT|ROLLBACK|ABORT)\b/i

        module_function

        def idempotency_error?(err)
          msg = err.is_a?(Exception) ? err.message : err.to_s
          IDEMPOTENT_RE.match?(msg)
        end

        def apply_migrations(pool, migrations_dir, namespace: '')
          files = list_sql_files(migrations_dir)
          return if files.empty?

          ctx = { dir: migrations_dir, namespace:, applied: open_ledger(pool), failures: [] }
          files.each { |file| run_one(pool, file, ctx) }
          raise_failures(ctx[:failures]) unless ctx[:failures].empty?
          nil
        end

        def list_sql_files(dir)
          return [] unless Dir.exist?(dir)

          Dir.children(dir).select { |f| f.end_with?('.sql') }.sort
        end

        def open_ledger(pool)
          pool.query(%(CREATE TABLE IF NOT EXISTS "#{MIGRATION_LEDGER}" ("file" VARCHAR PRIMARY KEY, ) \
                     %("applied_at" TIMESTAMPTZ NOT NULL DEFAULT now(), "namespace" VARCHAR)))
          pool.query(%(SELECT "file" FROM "#{MIGRATION_LEDGER}"))[:rows].to_set do |row|
            (row['file'] || row[:file]).to_s
          end
        end

        def run_one(pool, file, ctx)
          key = ctx[:namespace].empty? ? file : "#{ctx[:namespace]}/#{file}"
          sql = DuckdbDialect.translate_ddl_to_duckdb(File.read(File.join(ctx[:dir], file)), source: file)
          return if ctx[:applied].include?(key)

          execute_atomic(pool, sql, key, ctx[:namespace])
        rescue StandardError => e
          ctx[:failures] << { file:, message: e.message } unless idempotency_error?(e)
        end

        def execute_atomic(pool, sql, key, namespace)
          stmts = extract_statements(sql)
          transaction = pool.transaction
          apply_in_tx(transaction, stmts, key, namespace)
          transaction.commit
        end

        def extract_statements(sql)
          mapped = DuckdbDialect.split_sql_statements(sql).map do |stmt|
            { text: stmt[:text], command: DuckdbDialect.mask_sql(stmt[:text]).sub(/;\s*\z/, '').strip }
          end
          stmts = mapped.reject { |stmt| stmt[:command].empty? }
          strip_outer_tx(stmts)
          assert_no_inner_tx!(stmts)
          stmts
        end

        def strip_outer_tx(stmts)
          return unless stmts.length >= 2 && BEGIN_RE.match?(stmts.first[:command]) &&
                        COMMIT_RE.match?(stmts.last[:command])

          stmts.shift
          stmts.pop
        end

        def assert_no_inner_tx!(stmts)
          return unless stmts.any? { |stmt| TX_CMD_RE.match?(stmt[:command]) }

          raise 'A migration file must commit atomically. ' \
                'Use a single outer BEGIN/COMMIT or omit the transaction commands.'
        end

        def apply_in_tx(transaction, stmts, key, namespace)
          transaction.query(stmts.map { |stmt| stmt[:text] }.join) unless stmts.empty?
          transaction.query(%(INSERT INTO "#{MIGRATION_LEDGER}" ("file", "namespace") VALUES (?, ?)), [key, namespace])
        rescue StandardError => e
          rollback_tx(transaction, e)
          raise
        end

        def rollback_tx(transaction, original)
          transaction.rollback
        rescue StandardError => e
          raise Database::RollbackError.new(original, e)
        end

        def raise_failures(failures)
          list = failures.map { |failure| "  - #{failure[:file]}: #{failure[:message]}" }.join("\n")
          raise "Migrations failed — #{failures.length} file(s) had non-idempotency errors; " \
                "the app would boot with a missing/partial schema:\n#{list}"
        end
      end
    end
  end
end
