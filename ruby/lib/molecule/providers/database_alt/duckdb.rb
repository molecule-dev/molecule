# frozen_string_literal: true

require 'fileutils'
require_relative '../../process_lifecycle'
require_relative '../../secrets'
require_relative 'duckdb_dialect'
require_relative 'duckdb_pool'
require_relative 'duckdb_store'

module Molecule
  module Providers
    module DatabaseAlt
      # Embedded DuckDB database provider (@molecule/api-database-duckdb).
      module Duckdb
        MEMORY_PATH = ':memory:'
        DEFAULT_DUCKDB_PATH = './data/app.duckdb'
        DEFAULT_MEMORY_LIMIT = '1GB'
        DEFAULT_THREADS = 4
        STATEMENT_IN_MESSAGE_CAP = 200
        SQL_CAPABILITIES = DuckdbDialect::SQL_CAPABILITIES

        SECRET_DEFINITIONS = [
          {
            key: 'DUCKDB_PATH',
            description: 'DuckDB database path — Filesystem path of the DuckDB database file ' \
                         '(created on first run), or :memory:.',
            required: false,
            example: './data/app.duckdb',
            default: './data/app.duckdb'
          }
        ].freeze

        Secrets.register_secrets(SECRET_DEFINITIONS)

        # Executes DuckDB queries with statement context annotations and row normalization.
        module QueryRunner
          module_function

          def run(connection, text, values = nil)
            with_statement_context(text) { execute_statement(connection, text, values) }
          end

          def with_statement_context(sql)
            yield
          rescue StandardError => e
            annotate_statement_error(e, sql)
            raise
          end

          def annotate_statement_error(error, sql)
            return if error.frozen? || (error.respond_to?(:sql) && error.sql)

            one_line = sql.gsub(/\s+/, ' ').strip[0, STATEMENT_IN_MESSAGE_CAP]
            msg = "#{error.message} — in: #{one_line}"
            error.define_singleton_method(:sql) { sql }
            error.define_singleton_method(:message) { msg }
          end

          def execute_statement(connection, text, values)
            prepared = values && !values.empty? ? connection.prepare(text) : nil
            begin
              prepared&.bind(values)
              result = prepared ? prepared.run : connection.run(text)
              extract_result(result)
            ensure
              prepared&.destroy_sync
            end
          end

          def extract_result(result)
            return { rows: [], rowCount: result.rows_changed } unless result.query_result?

            rows = DuckdbDialect.normalize_duckdb_rows(result.row_objects)
            { rows:, rowCount: rows.length }
          ensure
            result&.close_sync
          end
        end

        class << self
          def sql_capabilities = SQL_CAPABILITIES

          def instance_options_for(config = {})
            cfg = config.transform_keys(&:to_sym)
            opts = { 'memory_limit' => resolve_memory_limit(cfg), 'threads' => resolve_threads(cfg) }
            opts['access_mode'] = 'READ_ONLY' if cfg[:readOnly] || cfg[:read_only]
            opts.merge((cfg[:config] || {}).transform_keys(&:to_s))
          end

          def choose_path(config = {})
            cfg = config.transform_keys(&:to_sym)
            return cfg[:path] if cfg[:path] && !cfg[:path].empty?

            env_path = ENV.fetch('DUCKDB_PATH', nil)
            env_path && !env_path.empty? ? env_path : DEFAULT_DUCKDB_PATH
          end

          def run_duckdb_query(connection, text, values = nil) = QueryRunner.run(connection, text, values)

          def create_duckdb_connection_pool(name, opener, timeout_ms = DEFAULT_ACQUIRE_TIMEOUT_MS)
            ConnectionPool.new(name:, opener:, timeout_ms:)
          end

          def create_pool(config = {}, opener: nil)
            cfg = config.transform_keys(&:to_sym)
            timeout = cfg[:acquireTimeoutMillis] || cfg[:acquire_timeout_millis] || DEFAULT_ACQUIRE_TIMEOUT_MS
            create_duckdb_connection_pool('DuckDB', opener || default_opener(cfg), timeout)
          end

          def create_store(pool) = DuckdbStore.new(pool)

          def apply_migrations(pool, migrations_dir, namespace: '')
            DuckdbMigrator.apply_migrations(pool, migrations_dir, namespace:)
          end

          def create_migrator(migrations_dir, namespace: '', pool_factory: method(:create_pool))
            lambda do
              pool = pool_factory.call
              begin
                apply_migrations(pool, migrations_dir, namespace:)
              ensure
                pool.end
              end
            end
          end

          def register_lifecycle_integration(ping:, close:, created:)
            ProcessLifecycle.register_readiness_check(
              name: 'database', critical: true, timeoutMs: 2_000, description: 'DuckDB accepts a query', check: ping
            )
            ProcessLifecycle.register_shutdown_hook(
              name: 'database-pool', order: 40, timeoutMs: 10_000, run: -> { close.call if created.call }
            )
          end

          private

          def resolve_memory_limit(cfg)
            cfg[:memoryLimit] || cfg[:memory_limit] || ENV.fetch('DUCKDB_MEMORY_LIMIT', nil) || DEFAULT_MEMORY_LIMIT
          end

          def resolve_threads(cfg)
            val = cfg[:threads]
            env_val = ENV.fetch('DUCKDB_THREADS', nil)
            val = env_val if val.nil? && env_val && !env_val.empty?
            (val.nil? ? DEFAULT_THREADS : val).to_s
          end

          def default_opener(cfg)
            lambda do
              path = choose_path(cfg)
              opts = instance_options_for(cfg)
              raise "DuckDB native driver not configured for #{path} (#{opts.inspect}); pass an opener or driver."
            end
          end
        end
      end
    end
  end
end
