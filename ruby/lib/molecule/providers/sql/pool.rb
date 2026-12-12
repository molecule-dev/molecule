# frozen_string_literal: true

require 'connection_pool'
require_relative '../../database'
require_relative 'drivers'

module Molecule
  module Providers
    module Sql
      # Explicit transaction handles keep all queries on one leased connection.
      class Connection
        attr_reader :owner

        def initialize(owner, pool)
          @owner = owner
          @pool = pool
          @driver = pool.checkout
          @in_transaction = false
        end

        def query(text, values = nil)
          raise 'Query on a released connection' unless @driver

          @driver.query(text, values || [])
        end

        def start
          query('BEGIN')
          @in_transaction = true
          self
        rescue StandardError
          discard
          raise
        end

        def commit = finish('COMMIT')
        def rollback = finish('ROLLBACK')

        def release
          return unless @driver
          return discard if @in_transaction

          @driver = nil
          @pool.checkin
        end

        private

        def finish(command)
          return unless @in_transaction

          query(command)
          @in_transaction = false
        ensure
          release
        end

        def discard
          @in_transaction = false
          @pool.discard_current_connection(&:close)
          release
        end
      end

      # A pool can be used directly or through the database registry.
      class Pool
        DRIVERS = { postgresql: Postgres, mysql: Mysql, sqlite: Sqlite }.freeze
        attr_reader :dialect

        def initialize(dialect, url, size: 5)
          @dialect = dialect
          @url = url
          driver = DRIVERS.fetch(dialect)
          size = 1 if dialect == :sqlite && url == ':memory:'
          @pool = ConnectionPool.new(size:) { driver.new(url) }
        end

        def connect
          raise 'Use pool.query() inside withTransaction()' if current

          Connection.new(self, @pool)
        end

        def query(text, values = nil)
          active = current
          return active.query(text, values) if active

          @pool.with { |driver| driver.query(text, values || []) }
        end

        def migration_session(&)
          raise 'Run migrations outside an open transaction.' if current
          return @pool.with(&) unless dialect == :mysql

          driver = Mysql.new(@url, migration: true)
          yield driver
        ensure
          driver&.close
        end

        def transaction = connect.start
        def close = @pool.shutdown(&:close)

        private

        def current
          tx = Database.active_transaction
          tx if tx.is_a?(Connection) && tx.owner.equal?(self)
        end
      end
    end
  end
end
