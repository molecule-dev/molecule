# frozen_string_literal: true

require 'json'
require 'securerandom'
require 'time'
require_relative '../../analytics'
require_relative '../../database'
require_relative '../sql/dialect'
require_relative 'store_sql'

module Molecule
  module Providers
    module DatabaseAlt
      # Cloudflare D1 database provider (@molecule/api-database-d1).
      module D1
        STATEMENT_IN_MESSAGE_CAP = 200
        SQLITE_CODE_RE = /\ASQLITE_[A-Z0-9_]+\z/

        SQL_CAPABILITIES = {
          'fk-referential-action' => {
            support: 'native',
            note: 'D1 runs SQLite, whose engine enforces the action; D1 schema is applied out of ' \
                  'band with `wrangler d1 migrations apply`, so the bond itself sets no pragma.'
          },
          'partial-index' => {
            support: 'native',
            note: 'D1 runs SQLite and supports partial indexes; the statement applies as written.'
          },
          'unique-partial-index' => {
            support: 'native',
            note: 'D1 runs SQLite and supports UNIQUE partial indexes; only rows matching the ' \
                  'predicate are constrained.'
          }
        }.freeze

        # Lightweight connection handle delegating directly to the D1 pool.
        class Connection
          def initialize(pool) = @pool = pool
          def query(text, values = nil) = @pool.query(text, values)
          def release = nil
        end

        # DatabasePool over a Cloudflare D1 binding. Deliberately omits #transaction.
        class Pool
          attr_reader :dialect

          def initialize(database:)
            unless database.respond_to?(:prepare)
              raise ArgumentError,
                    'D1 provider: `database` must be a D1 binding (e.g. env.DB). ' \
                    'Bindings arrive per-invocation on `env` — pass it in when wiring the bond.'
            end

            @database = database
            @dialect = :sqlite
            @connection = Connection.new(self)
          end

          def query(text, values = nil)
            sql, params = Sql::Dialect.convert(text, values || [])
            with_statement_context(sql) do
              coerced = params.map { |value| coerce_param(value) }
              result = @database.prepare(sql).bind(*coerced).all
              normalize_result(result)
            end
          end

          def connect = @connection
          def end = nil
          alias close end

          private

          def normalize_result(result)
            rows = lookup_field(result, :results, [])
            meta = lookup_field(result, :meta, {})
            changes = lookup_field(meta, :changes, 0)
            { rows:, rowCount: rows.empty? ? changes : rows.length }
          end

          def lookup_field(hash, key, fallback)
            return fallback unless hash

            val = hash.key?(key) ? hash[key] : hash[key.to_s]
            val.nil? ? fallback : val
          end

          def with_statement_context(sql)
            yield
          rescue StandardError => e
            report_failure(e)
            annotate_error(e, sql)
            raise
          end

          def report_failure(error)
            code = error.respond_to?(:code) ? error.code : nil
            name = code.is_a?(String) && SQLITE_CODE_RE.match?(code) ? code : 'D1Error'
            Analytics.track_bond_failure(bond: 'database-d1', operation: 'query', error: { name: })
          end

          def annotate_error(error, sql)
            return if error.frozen? || (error.respond_to?(:sql) && error.sql)

            one_line = sql.gsub(/\s+/, ' ').strip[0, STATEMENT_IN_MESSAGE_CAP]
            annotated = "#{error.message} — in: #{one_line}"
            error.define_singleton_method(:sql) { sql }
            error.define_singleton_method(:message) { annotated }
          end

          def coerce_param(value)
            case value
            when nil then nil
            when true then 1
            when false then 0
            when Time then value.getutc.iso8601(3)
            when Hash, Array then JSON.generate(value)
            else value
            end
          end
        end

        # SQLite-dialect DataStore running against a D1 Pool.
        class Store
          def initialize(pool) = @pool = pool

          def find_by_id(table, id)
            StoreSql.assert_safe_identifier!(table)
            @pool.query(%(SELECT * FROM "#{table}" WHERE "id" = ? LIMIT 1), [id])[:rows].first
          end

          def find_one(table, where)
            StoreSql.assert_safe_identifier!(table)
            Database::Guards.conditions(where, 'findOne')
            built = WhereBuilder.new.build(where)
            sql = %(SELECT * FROM "#{table}" #{built[:clause]} LIMIT 1).gsub(/\s+/, ' ').strip
            @pool.query(sql, built[:values])[:rows].first
          end

          def find_many(table, options = {})
            StoreSql.assert_safe_identifier!(table)
            Database::Guards.options(options)
            opts = options.transform_keys(&:to_sym)
            built = WhereBuilder.new.build(opts[:where])
            sql = select_sql(table, opts, built[:clause])
            @pool.query(sql, built[:values])[:rows]
          end

          def count(table, where = [])
            StoreSql.assert_safe_identifier!(table)
            Database::Guards.conditions(where, 'count') unless where.nil?
            built = WhereBuilder.new.build(where)
            sql = %(SELECT COUNT(*) AS "count" FROM "#{table}" #{built[:clause]}).strip
            row = @pool.query(sql, built[:values])[:rows].first
            (row&.fetch('count', nil) || row&.fetch(:count, 0) || 0).to_i
          end

          def create(table, data)
            StoreSql.assert_safe_identifier!(table)
            attrs = data.transform_keys(&:to_s)
            attrs = { 'id' => SecureRandom.uuid }.merge(attrs) if attrs['id'].nil?
            attrs.each_key { |key| StoreSql.assert_safe_identifier!(key) }
            run_insert(table, attrs)
          end

          def update_by_id(table, id, data)
            StoreSql.assert_safe_identifier!(table)
            return noop_update(table, id) if data.empty?

            attrs = data.transform_keys(&:to_s)
            attrs.each_key { |key| StoreSql.assert_safe_identifier!(key) }
            run_update_by_id(table, id, attrs)
          end

          def update_many(table, where, data)
            StoreSql.check_non_empty_where!(where, 'update')
            StoreSql.assert_safe_identifier!(table)
            attrs = data.transform_keys(&:to_s)
            attrs.each_key { |key| StoreSql.assert_safe_identifier!(key) }
            run_update_many(table, where, attrs)
          end

          def delete_by_id(table, id)
            StoreSql.assert_safe_identifier!(table)
            result = @pool.query(%(DELETE FROM "#{table}" WHERE "id" = ?), [id])
            { data: nil, affected: result[:rowCount] || 0 }
          end

          def delete_many(table, where)
            StoreSql.check_non_empty_where!(where, 'delete')
            StoreSql.assert_safe_identifier!(table)
            built = WhereBuilder.new.build(where)
            result = @pool.query(%(DELETE FROM "#{table}" #{built[:clause]}).strip, built[:values])
            { data: nil, affected: result[:rowCount] || 0 }
          end

          private

          def select_sql(table, opts, clause)
            fields = StoreSql.build_select_fields(opts[:select])
            order = StoreSql.build_order_by(opts[:orderBy])
            paging = StoreSql.build_limit_offset(opts)
            ["SELECT #{fields} FROM \"#{table}\"", clause, order, paging].reject(&:empty?).join(' ')
          end

          def run_insert(table, attrs)
            cols = attrs.keys.map { |k| %("#{k}") }.join(', ')
            marks = Array.new(attrs.size, '?').join(', ')
            sql = %(INSERT INTO "#{table}" (#{cols}) VALUES (#{marks}) RETURNING *)
            result = @pool.query(sql, attrs.values)
            { data: result[:rows].first, affected: result[:rowCount] || 0 }
          end

          def noop_update(table, id)
            row = find_by_id(table, id)
            { data: row, affected: row ? 1 : 0 }
          end

          def run_update_by_id(table, id, attrs)
            sets = attrs.keys.map { |k| %("#{k}" = ?) }.join(', ')
            sql = %(UPDATE "#{table}" SET #{sets} WHERE "id" = ? RETURNING *)
            result = @pool.query(sql, attrs.values + [id])
            { data: result[:rows].first, affected: result[:rowCount] || 0 }
          end

          def run_update_many(table, where, attrs)
            sets = attrs.keys.map { |k| %("#{k}" = ?) }.join(', ')
            built = WhereBuilder.new.build(where)
            sql = %(UPDATE "#{table}" SET #{sets} #{built[:clause]}).strip
            result = @pool.query(sql, attrs.values + built[:values])
            { data: nil, affected: result[:rowCount] || 0 }
          end
        end

        def self.sql_capabilities = SQL_CAPABILITIES
        def self.create_pool(database:) = Pool.new(database:)
        def self.create_database_pool(database:) = create_pool(database:)
        def self.create_provider(database:) = Store.new(create_pool(database:))
      end
    end
  end
end
