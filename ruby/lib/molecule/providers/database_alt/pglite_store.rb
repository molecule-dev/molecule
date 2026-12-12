# frozen_string_literal: true

require 'json'
require 'securerandom'
require_relative '../../database'
require_relative 'store_sql'

module Molecule
  module Providers
    module DatabaseAlt
      # Internal SQL, UUID-guard, and JSON-serialization helpers for PgliteStore.
      module PgliteStoreHelpers
        UUID_RE = /\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z/i

        private

        def select_sql(table, opts, clause)
          fields = StoreSql.build_select_fields(opts[:select])
          order = StoreSql.build_order_by(opts[:orderBy])
          paging = StoreSql.build_limit_offset(opts)
          "SELECT #{fields} FROM \"#{table}\" #{clause} #{order} #{paging}".strip
        end

        def prepare_create_attrs(table, data)
          attrs = data.transform_keys(&:to_s)
          attrs = { 'id' => SecureRandom.uuid }.merge(attrs) if attrs['id'].nil? && table_has_id_column?(table)
          attrs.each_key { |key| StoreSql.assert_safe_identifier!(key) }
          serialize_json_values(table, attrs)
        end

        def validated_attrs(data)
          attrs = data.transform_keys(&:to_s)
          attrs.each_key { |key| StoreSql.assert_safe_identifier!(key) }
          attrs
        end

        def noop_update(table, id)
          res = @pool.query(%(SELECT * FROM "#{table}" WHERE "id" = $1), [id])
          { data: res[:rows].first, affected: res[:rowCount] || 0 }
        end

        def run_update_by_id(table, id, data)
          attrs = serialize_json_values(table, validated_attrs(data))
          sets = numbered_assignments(attrs)
          sql = %(UPDATE "#{table}" SET #{sets} WHERE "id" = $#{attrs.size + 1} RETURNING *)
          res = @pool.query(sql, attrs.values + [id])
          { data: res[:rows].first, affected: res[:rowCount] || 0 }
        end

        def numbered_assignments(attrs)
          attrs.keys.each_with_index.map { |k, i| %("#{k}" = $#{i + 1}) }.join(', ')
        end

        def invalid_uuid_input?(error, id)
          code = error.respond_to?(:code) ? error.code : nil
          code == '22P02' && /invalid input syntax for type uuid/i.match?(error.message) && !UUID_RE.match?(id.to_s)
        end

        def table_has_id_column?(table)
          cacheable = Database.active_transaction.nil?
          return @id_cache[table] if cacheable && @id_cache.key?(table)

          sql = 'SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() ' \
                "AND table_name = $1 AND column_name = 'id' LIMIT 1"
          has = !@pool.query(sql, [table])[:rows].empty?
          @id_cache[table] = has if cacheable
          has
        end

        def table_json_columns(table)
          cacheable = Database.active_transaction.nil?
          return @json_cache[table] if cacheable && @json_cache.key?(table)

          sql = 'SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() ' \
                "AND table_name = $1 AND data_type IN ('json', 'jsonb')"
          cols = @pool.query(sql, [table])[:rows].to_set { |r| (r['column_name'] || r[:column_name]).to_s }
          @json_cache[table] = cols if cacheable
          cols
        end

        def serialize_json_values(table, data)
          return data unless data.values.any? { |val| structured_json?(val) }

          json_cols = table_json_columns(table)
          return data if json_cols.empty?

          data.transform_keys(&:to_s).to_h { |k, v| [k, encode_if_json_col(k, v, json_cols)] }
        end

        def structured_json?(value) = value.is_a?(Hash) || value.is_a?(Array)

        def encode_if_json_col(key, value, json_cols)
          structured_json?(value) && json_cols.include?(key) ? JSON.generate(value) : value
        end
      end

      # PGlite / PostgreSQL-dialect DataStore (@molecule/api-database-pglite).
      class PgliteStore
        include PgliteStoreHelpers

        def initialize(pool)
          @pool = pool
          @id_cache = {}
          @json_cache = {}
        end

        def find_by_id(table, id)
          StoreSql.assert_safe_identifier!(table)
          @pool.query(%(SELECT * FROM "#{table}" WHERE "id" = $1 LIMIT 1), [id])[:rows].first
        rescue StandardError => e
          return nil if invalid_uuid_input?(e, id)

          raise
        end

        def find_one(table, where)
          StoreSql.assert_safe_identifier!(table)
          Database::Guards.conditions(where, 'findOne')
          built = WhereBuilder.new(postgres: true).build(where)
          @pool.query(%(SELECT * FROM "#{table}" #{built[:clause]} LIMIT 1), built[:values])[:rows].first
        end

        def find_many(table, options = {})
          StoreSql.assert_safe_identifier!(table)
          Database::Guards.options(options)
          opts = options.transform_keys(&:to_sym)
          built = WhereBuilder.new(postgres: true).build(opts[:where])
          @pool.query(select_sql(table, opts, built[:clause]), built[:values])[:rows]
        end

        def count(table, where = nil)
          StoreSql.assert_safe_identifier!(table)
          Database::Guards.conditions(where, 'count') unless where.nil?
          built = WhereBuilder.new(postgres: true).build(where)
          row = @pool.query(%(SELECT COUNT(*) AS "count" FROM "#{table}" #{built[:clause]}), built[:values])[:rows]
          (row.first&.fetch('count', nil) || row.first&.fetch(:count, 0) || 0).to_i
        end

        def create(table, data)
          StoreSql.assert_safe_identifier!(table)
          attrs = prepare_create_attrs(table, data)
          cols = attrs.keys.map { |k| %("#{k}") }.join(', ')
          marks = (1..attrs.size).map { |i| "$#{i}" }.join(', ')
          res = @pool.query(%(INSERT INTO "#{table}" (#{cols}) VALUES (#{marks}) RETURNING *), attrs.values)
          { data: res[:rows].first, affected: res[:rowCount] || 0 }
        end

        def update_by_id(table, id, data)
          StoreSql.assert_safe_identifier!(table)
          return noop_update(table, id) if data.empty?

          run_update_by_id(table, id, data)
        rescue StandardError => e
          return { data: nil, affected: 0 } if invalid_uuid_input?(e, id)

          raise
        end

        def update_many(table, where, data)
          StoreSql.check_non_empty_where!(where, 'update')
          StoreSql.assert_safe_identifier!(table)
          attrs = serialize_json_values(table, validated_attrs(data))
          built = WhereBuilder.new(postgres: true, start_index: attrs.size + 1).build(where)
          sql = %(UPDATE "#{table}" SET #{numbered_assignments(attrs)} #{built[:clause]})
          res = @pool.query(sql, attrs.values + built[:values])
          { data: nil, affected: res[:rowCount] || 0 }
        end

        def delete_by_id(table, id)
          StoreSql.assert_safe_identifier!(table)
          res = @pool.query(%(DELETE FROM "#{table}" WHERE "id" = $1), [id])
          { data: nil, affected: res[:rowCount] || 0 }
        rescue StandardError => e
          return { data: nil, affected: 0 } if invalid_uuid_input?(e, id)

          raise
        end

        def delete_many(table, where)
          StoreSql.check_non_empty_where!(where, 'delete')
          StoreSql.assert_safe_identifier!(table)
          built = WhereBuilder.new(postgres: true).build(where)
          res = @pool.query(%(DELETE FROM "#{table}" #{built[:clause]}), built[:values])
          { data: nil, affected: res[:rowCount] || 0 }
        end
      end

      # PGlite migration runner matching PostgreSQL SQLSTATE idempotency semantics.
      module PgliteMigrator
        MIGRATION_LEDGER = '_molecule_migrations'
        IDEMPOTENT_PG_CODES = %w[42P07 42701 42710 42P06 42P04 42723].freeze
        MSG_RE = /already exists|duplicate (?:column|key|object) name|multiple primary keys for table/i

        module_function

        def idempotency_error?(err)
          code = err.respond_to?(:code) ? err.code : nil
          msg = err.is_a?(Exception) ? err.message : err.to_s
          return /\Amultiple primary keys for table /i.match?(msg) if code == '42P16'
          return IDEMPOTENT_PG_CODES.include?(code) if code && !code.empty?

          MSG_RE.match?(msg)
        end

        def apply_migrations(pool, migrations)
          sorted = migrations.map { |m| m.transform_keys(&:to_sym) }.sort_by { |m| m[:name] }
          return nil if sorted.empty?

          state = open_ledger(pool)
          failures = []
          sorted.each { |m| run_migration(pool, m, state, failures) }
          raise_failures(failures) unless failures.empty?
          nil
        end

        def open_ledger(pool)
          had = first_val(pool.query('SELECT to_regclass($1) AS t', [%("#{MIGRATION_LEDGER}")]), 't')
          others = first_val(pool.query(table_count_sql), 'n').to_i
          pool.query(ledger_ddl)
          rows = pool.query(%(SELECT "file" FROM "#{MIGRATION_LEDGER}"))[:rows]
          { applied: rows.to_set { |r| (r['file'] || r[:file]).to_s }, adopting: had.nil? && others.positive? }
        end

        def table_count_sql
          'SELECT count(*)::int AS n FROM information_schema.tables ' \
            "WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'"
        end

        def ledger_ddl
          %(CREATE TABLE IF NOT EXISTS "#{MIGRATION_LEDGER}" ) \
            '("file" TEXT PRIMARY KEY, "applied_at" TIMESTAMPTZ NOT NULL DEFAULT now())'
        end

        def first_val(res, key)
          row = res[:rows].first
          row && (row[key] || row[key.to_sym])
        end

        def run_migration(pool, migration, state, failures)
          return if state[:applied].include?(migration[:name])

          pool.exec(migration[:sql])
          record(pool, migration[:name])
        rescue StandardError => e
          handle_migration_error(pool, migration[:name], state[:adopting], e, failures)
        end

        def handle_migration_error(pool, name, adopting, error, failures)
          if idempotency_error?(error)
            record(pool, name) if adopting
          else
            failures << { file: name, message: error.message }
          end
        end

        def record(pool, file)
          pool.query(%(INSERT INTO "#{MIGRATION_LEDGER}" ("file") VALUES ($1) ON CONFLICT DO NOTHING), [file])
        end

        def raise_failures(failures)
          list = failures.map { |f| "  - #{f[:file]}: #{f[:message]}" }.join("\n")
          raise "Migrations failed — #{failures.length} file(s) had non-idempotency errors; " \
                "the app would boot with a missing/partial schema:\n#{list}"
        end
      end
    end
  end
end
