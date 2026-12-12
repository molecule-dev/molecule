# frozen_string_literal: true

require_relative '../../secrets'
require_relative 'connection_lock'
require_relative 'duckdb'

module Molecule
  module Providers
    module DatabaseAlt
      # Hosted MotherDuck database provider (@molecule/api-database-motherduck).
      module Motherduck
        DEFAULT_CONNECTION_STRING = 'md:'
        DEFAULT_TOKEN_ENV = 'MOTHERDUCK_TOKEN'
        SQL_CAPABILITIES = Duckdb::SQL_CAPABILITIES

        SECRET_DEFINITIONS = [
          {
            key: 'MOTHERDUCK_TOKEN',
            description: 'MotherDuck token — Create one in the MotherDuck UI (app.motherduck.com): ' \
                         'Settings → "+ Create token". Read/Write by default, or Read Scaling; expiry optional.',
            helpUrl: 'https://motherduck.com/docs/key-tasks/authenticating-and-connecting-to-motherduck/' \
                     'authenticating-to-motherduck',
            required: true,
            example: 'eyJhbGciOiJSUzI1NiIs… (the token the UI shows once at creation)'
          },
          {
            key: 'MOTHERDUCK_DATABASE',
            description: 'MotherDuck database — The md: connection string: "md:" for the default database, ' \
                         'or "md:my_db".',
            required: false,
            example: 'md:my_db',
            default: 'md:'
          }
        ].freeze

        Secrets.register_secrets(SECRET_DEFINITIONS)

        class << self
          def sql_capabilities = SQL_CAPABILITIES

          def choose_connection_string(config = {})
            cfg = config.transform_keys(&:to_sym)
            conn = cfg[:connectionString] || cfg[:connection_string]
            return conn if conn && !conn.empty?

            ENV.fetch('MOTHERDUCK_DATABASE', nil) || DEFAULT_CONNECTION_STRING
          end

          def resolve_token(config = {})
            cfg = config.transform_keys(&:to_sym)
            return cfg[:token] if cfg[:token] && !cfg[:token].empty?

            env_name = cfg[:tokenEnv] || cfg[:token_env] || DEFAULT_TOKEN_ENV
            ENV.fetch(env_name, nil)
          end

          def create_pool(config = {}, instance_opener: nil)
            cfg = config.transform_keys(&:to_sym)
            timeout = cfg[:acquireTimeoutMillis] || cfg[:acquire_timeout_millis] || Duckdb::DEFAULT_ACQUIRE_TIMEOUT_MS
            opener = build_opener(cfg, instance_opener)
            Duckdb.create_duckdb_connection_pool('MotherDuck', opener, timeout)
          end

          def create_store(pool) = Duckdb.create_store(pool)

          def run_migrations_on(pool, migrations_dir, namespace: '')
            Duckdb.apply_migrations(pool, migrations_dir, namespace:)
          end

          def create_migrator(migrations_dir, namespace: '', pool_factory: method(:create_pool))
            lambda do
              p = pool_factory.call
              begin
                run_migrations_on(p, migrations_dir, namespace:)
              ensure
                p.end
              end
            end
          end

          private

          def build_opener(cfg, instance_opener)
            lambda do
              conn_str = choose_connection_string(cfg)
              token = resolve_token(cfg)
              if token.nil? && ENV.fetch('motherduck_token', nil).nil?
                raise Secrets.config_not_configured_error('MOTHERDUCK_TOKEN', 'the MotherDuck database')
              end

              opts = build_instance_options(token, cfg[:config])
              instance = open_instance(conn_str, opts, instance_opener)
              { instance:, lock: ConnectionLock.new(driver_name: 'DuckDB') }
            end
          end

          def build_instance_options(token, extra)
            opts = token ? { 'motherduck_token' => token } : {}
            opts.merge((extra || {}).transform_keys(&:to_s))
          end

          def open_instance(conn_str, opts, instance_opener)
            return instance_opener.call(conn_str, opts) if instance_opener

            raise "MotherDuck native driver not configured for #{conn_str}; pass an instance_opener."
          end
        end
      end
    end
  end
end
