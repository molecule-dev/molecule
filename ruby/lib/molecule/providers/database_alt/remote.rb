# frozen_string_literal: true

require_relative 'remote_clients'
require_relative 'remote_native_adapters'

module Molecule
  module Providers
    module DatabaseAlt
      # Engine-specific connection bootstrap helpers for @molecule/api-database-remote.
      module RemoteConnector
        RemoteDbError = RemoteCore::RemoteDbError

        module_function

        def dispatch(conn, hooks, opts)
          readonly = conn[:readonly] == true
          pool_size = conn[:poolSize] || conn[:pool_size] || RemoteClients::DEFAULT_POOL_SIZE
          case conn[:type].to_s
          when 'postgresql' then connect_pg(conn[:url], readonly, pool_size, hooks, opts)
          when 'mysql' then connect_mysql(conn[:url], readonly, pool_size, hooks, opts)
          when 'sqlite' then connect_sqlite(conn[:url], readonly, hooks, opts)
          else raise RemoteDbError.new('unsupported-type', "Unsupported remote database type: #{conn[:type]}")
          end
        end

        def connect_pg(url, readonly, pool_size, hooks, opts)
          target = RemoteCore::Target.server_target(
            url, 'postgresql', allow_private_networks: allow_private?(opts), resolve: hooks[:resolve]
          )
          factory = hooks[:pgPoolFactory] || hooks[:pg_pool_factory] || ->(cfg) { NativePgPool.new(cfg) }
          pool = build_pg_pool(factory, target, pool_size)
          probe_pg_pool(pool)
          RemoteClients::PgClient.new(pool, readonly)
        end

        def build_pg_pool(factory, target, pool_size)
          cfg = { connectionString: target[:connectionString], max: pool_size }
          cfg[:ssl] = target[:ssl] if target[:ssl]
          factory.call(cfg)
        rescue RemoteDbError
          raise
        rescue StandardError => e
          raise RemoteDbError.new('connection-failed', "Postgres connect failed: #{e.message}")
        end

        def probe_pg_pool(pool)
          probe = pool.connect
          probe.release
        rescue StandardError => e
          safe_end(pool)
          raise RemoteDbError.new('connection-failed', "Postgres connect failed: #{e.message}")
        end

        def connect_mysql(url, readonly, pool_size, hooks, opts)
          target = RemoteCore::Target.server_target(
            url, 'mysql', allow_private_networks: allow_private?(opts), resolve: hooks[:resolve]
          )
          factory = hooks[:mysqlPoolFactory] || hooks[:mysql_pool_factory] || ->(cfg) { NativeMysqlPool.new(cfg) }
          pool = build_mysql_pool(factory, target, pool_size)
          probe_mysql_pool(pool)
          RemoteClients::MysqlClient.new(pool, RemoteCore::Target.parse_mysql_database(target[:connectionString]),
                                         readonly)
        end

        def build_mysql_pool(factory, target, pool_size)
          factory.call(uri: target[:connectionString], connectionLimit: pool_size, multipleStatements: false)
        rescue RemoteDbError
          raise
        rescue StandardError => e
          raise RemoteDbError.new('connection-failed', "MySQL connect failed: #{e.message}")
        end

        def probe_mysql_pool(pool)
          pool.query('SELECT 1', [])
        rescue StandardError => e
          safe_end(pool)
          raise RemoteDbError.new('connection-failed', "MySQL connect failed: #{e.message}")
        end

        def connect_sqlite(url, readonly, hooks, opts)
          roots = opts[:sqliteRoots] || opts[:sqlite_roots] || []
          file = RemoteCore::Target.sqlite_file_within(url, roots)
          factory = hooks[:sqliteFactory] || hooks[:sqlite_factory] || default_sqlite_factory
          RemoteClients::SqliteClient.new(factory.call(file, { readonly: }), readonly)
        rescue RemoteDbError
          raise
        rescue StandardError => e
          raise RemoteDbError.new('connection-failed', "SQLite open failed: #{e.message}")
        end

        def allow_private?(opts) = (opts[:allowPrivateNetworks] || opts[:allow_private_networks]) == true

        def default_sqlite_factory
          ->(file, opts) { NativeSqliteAdapter.new(file, readonly: opts[:readonly] == true) }
        end

        def safe_end(pool)
          pool.end
        rescue StandardError
          nil
        end
      end

      # User-supplied remote database inspection utility (@molecule/api-database-remote).
      module Remote
        RemoteDbError = RemoteCore::RemoteDbError
        DEFAULT_TIMEOUT_MS = RemoteClients::DEFAULT_TIMEOUT_MS
        DEFAULT_MAX_ROWS = RemoteClients::DEFAULT_MAX_ROWS
        DEFAULT_POOL_SIZE = RemoteClients::DEFAULT_POOL_SIZE

        class << self
          def mutating?(sql) = RemoteCore::Keywords.mutating?(sql)
          alias is_mutating mutating?

          def server_target(url, engine, allow_private_networks: false, resolve: nil)
            RemoteCore::Target.server_target(url, engine, allow_private_networks:, resolve:)
          end

          def sqlite_file_within(url, roots) = RemoteCore::Target.sqlite_file_within(url, roots)
          def parse_mysql_database(uri) = RemoteCore::Target.parse_mysql_database(uri)
          def quote_identifier(name) = RemoteCore::Target.quote_identifier(name)
          def collect_indexes(rows) = RemoteCore::Target.collect_indexes(rows)
          def collect_foreign_keys(rows) = RemoteCore::Target.collect_foreign_keys(rows)
          def create_pg_remote_db(pool, readonly) = RemoteClients::PgClient.new(pool, readonly)

          def create_mysql_remote_db(pool, default_db, readonly)
            RemoteClients::MysqlClient.new(pool, default_db, readonly)
          end

          def create_sqlite_remote_db(db, readonly) = RemoteClients::SqliteClient.new(db, readonly)

          def connect_remote(connection, hooks: {}, options: {})
            conn = connection.transform_keys(&:to_sym)
            unless conn[:url].is_a?(String) && !conn[:url].empty?
              raise RemoteDbError.new('invalid-config', 'connection.url is required')
            end

            RemoteConnector.dispatch(conn, hooks.transform_keys(&:to_sym), options.transform_keys(&:to_sym))
          end
        end
      end
    end
  end
end
