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
          @state = :open
        end

        def query(text, values = nil)
          raise 'Query on a released connection' unless @driver
          raise "Transaction already #{@state}" if %i[committed rolled_back].include?(@state)

          @driver.query(text, values || [])
        end

        def start
          query('BEGIN')
          @state = :active
          self
        rescue StandardError
          discard
          raise
        end

        def commit = finish('COMMIT', :committed)
        def rollback = finish('ROLLBACK', :rolled_back)

        def release
          return unless @driver
          return discard if @state == :active

          @driver = nil
          @pool.checkin
        end

        private

        def finish(command, next_state)
          raise 'Transaction was already rolled back' if @state == :rolled_back && next_state == :committed
          return unless @state == :active

          query(command)
          @state = next_state
        ensure
          release
        end

        def discard
          @state = :rolled_back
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
          @size = dialect == :sqlite ? 1 : size
          @pool = ConnectionPool.new(size: @size) { driver.new(url) }
        end

        def stats
          { total: @size, idle: @pool.available, waiting: 0 }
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
        alias end close

        private

        def current
          tx = Database.active_transaction
          tx if tx.is_a?(Connection) && tx.owner.equal?(self)
        end
      end
    end
  end
end
