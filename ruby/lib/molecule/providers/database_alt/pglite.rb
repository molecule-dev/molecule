# frozen_string_literal: true

require 'fileutils'
require_relative '../../analytics'
require_relative '../../secrets'
require_relative 'pglite_pool'
require_relative 'pglite_store'

module Molecule
  module Providers
    module DatabaseAlt
      # Embedded PGlite database provider (@molecule/api-database-pglite).
      module Pglite
        MEMORY_DATA_DIR = 'memory://'
        DEFAULT_NODE_DATA_DIR = './data/pglite'
        SQLSTATE_RE = /\A[A-Z0-9]{5}\z/

        SQL_CAPABILITIES = {
          'fk-referential-action' => {
            support: 'native',
            note: 'PGlite is PostgreSQL compiled to WebAssembly; the bond applies the statement ' \
                  'as written and the engine enforces the action.'
          },
          'partial-index' => {
            support: 'native',
            note: 'PGlite is PostgreSQL and supports partial indexes; the statement is applied as written.'
          },
          'unique-partial-index' => {
            support: 'native',
            note: 'PGlite is PostgreSQL and supports UNIQUE partial indexes; the statement is applied ' \
                  'as written, so only rows matching the predicate are constrained.'
          }
        }.freeze

        SECRET_DEFINITIONS = [
          {
            key: 'PGLITE_DATA_DIR',
            description: 'PGlite data directory — a filesystem path (Node), idb://<name> ' \
                         '(browser IndexedDB), or memory:// (in memory).',
            required: false,
            example: './data/pglite',
            default: './data/pglite'
          }
        ].freeze

        Secrets.register_secrets(SECRET_DEFINITIONS)

        class << self
          def sql_capabilities = SQL_CAPABILITIES

          def choose_data_dir(config = {})
            cfg = config.transform_keys(&:to_sym)
            dir = cfg[:dataDir] || cfg[:data_dir]
            return dir if dir && !dir.empty?

            env_dir = ENV.fetch('PGLITE_DATA_DIR', nil)
            env_dir && !env_dir.empty? ? env_dir : DEFAULT_NODE_DATA_DIR
          end

          def report_failure(operation, error)
            code = error.respond_to?(:code) ? error.code : nil
            name = code.is_a?(String) && SQLSTATE_RE.match?(code) ? code : 'DatabaseError'
            Analytics.track_bond_failure(bond: 'database-pglite', operation:, error: { name: })
          end

          def create_pool(config = {}, opener: nil) = Pool.new(config, opener:)
          def create_store(pool) = PgliteStore.new(pool)
          def apply_migrations(pool, migrations) = PgliteMigrator.apply_migrations(pool, migrations)

          def create_migrator(migrations_dir, pool = nil)
            lambda do
              files = Dir.exist?(migrations_dir) ? Dir.children(migrations_dir).select { |f| f.end_with?('.sql') } : []
              migrations = files.map { |name| { name:, sql: File.read(File.join(migrations_dir, name)) } }
              apply_migrations(pool || create_pool, migrations)
            end
          end
        end
      end
    end
  end
end
