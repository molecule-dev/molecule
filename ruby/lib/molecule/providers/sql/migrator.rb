# frozen_string_literal: true

require 'time'
require_relative 'pool'
require_relative 'store'

module Molecule
  module Providers
    # Register a SQL pool, store and migration factory together.
    module Sql
      # Record only successful migration files. PostgreSQL uses plain filenames.
      class Migrator
        LEDGER = '_molecule_migrations'
        IDEMPOTENT_PG = %w[42P07 42701 42710 42P06 42P04 42723 42P16].freeze
        IDEMPOTENT_MYSQL = [1050, 1060, 1061, 1007].freeze

        def initialize(pool)
          @pool = pool
        end

        def call(directory, options = nil)
          namespace = @pool.dialect == :postgresql ? '' : options&.dig(:namespace).to_s
          -> { migrate(directory, namespace) }
        end

        private

        def migrate(directory, namespace)
          files = Dir.glob('*.sql', base: directory).sort
          return if files.empty?

          @pool.migration_session do |driver|
            applied = ledger(driver)
            files.each do |file|
              key = namespace.empty? ? file : "#{namespace}/#{file}"
              apply(driver, File.read(File.join(directory, file)), key, namespace) unless applied.include?(key)
            end
          end
          nil
        end

        def ledger(driver)
          driver.query(ledger_definition, [])
          driver.query("SELECT file FROM #{LEDGER}", [])[:rows].to_set { |row| row.fetch('file') }
        end

        def ledger_definition
          columns = case @pool.dialect
                    when :postgresql then 'file TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()'
                    when :mysql then 'file VARCHAR(255) PRIMARY KEY, applied_at VARCHAR(40) NOT NULL'
                    else 'file TEXT PRIMARY KEY, applied_at TEXT NOT NULL, namespace TEXT'
                    end
          "CREATE TABLE IF NOT EXISTS #{LEDGER} (#{columns})"
        end

        def apply(driver, sql, key, namespace)
          atomic = @pool.dialect == :sqlite
          body = atomic ? unwrap_transaction(sql) : sql
          driver.query('BEGIN', []) if atomic
          execute_sql(driver, body)
          record(driver, key, namespace)
          driver.query('COMMIT', []) if atomic
        rescue StandardError
          driver.query('ROLLBACK', []) if atomic
          raise
        end

        def execute_sql(driver, sql)
          driver.script(sql)
        rescue StandardError => e
          raise unless idempotent_error?(e)
        end

        def unwrap_transaction(sql)
          trimmed = sql.strip
          return sql unless /\ABEGIN(?:\s+TRANSACTION)?\s*;/i.match?(trimmed) && /;\s*COMMIT\s*;?\z/i.match?(trimmed)

          trimmed.sub(/\ABEGIN(?:\s+TRANSACTION)?\s*;/i, '').sub(/;\s*COMMIT\s*;?\z/i, ';')
        end

        def idempotent_error?(error)
          case @pool.dialect
          when :postgresql
            code = error.respond_to?(:result) && error.result&.result_error_field(PG::PG_DIAG_SQLSTATE)
            IDEMPOTENT_PG.include?(code)
          when :mysql
            error.respond_to?(:error_number) && IDEMPOTENT_MYSQL.include?(error.error_number)
          else
            /already exists|duplicate column/i.match?(error.message)
          end
        end

        def record(driver, key, namespace)
          case @pool.dialect
          when :postgresql
            driver.query("INSERT INTO #{LEDGER} (file) VALUES ($1) ON CONFLICT DO NOTHING", [key])
          when :mysql
            sql = "INSERT IGNORE INTO #{LEDGER} (file, applied_at) VALUES (?, ?)"
            driver.query(sql, [key, Time.now.utc.iso8601(3)])
          else
            sql = "INSERT OR IGNORE INTO #{LEDGER} (file, applied_at, namespace) VALUES (?, ?, ?)"
            driver.query(sql, [key, Time.now.utc.iso8601(3), namespace])
          end
        end
      end

      def self.install(dialect, url, **)
        pool = Pool.new(dialect, url, **)
        Database.pool = pool
        Database.store = Store.new(pool)
        Database.migrator = Migrator.new(pool)
        pool
      end
    end
  end
end
