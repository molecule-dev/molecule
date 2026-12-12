# frozen_string_literal: true

require_relative '../../analytics'
require_relative '../../database'
require_relative 'connection_lock'
require_relative 'duckdb_dialect'

module Molecule
  module Providers
    module DatabaseAlt
      module Duckdb
        DEFAULT_ACQUIRE_TIMEOUT_MS = 30_000

        # Leased connection checked out from a DuckDB/MotherDuck pool.
        class LeasedConnection
          def initialize(pool, conn, releaser)
            @pool = pool
            @conn = conn
            @releaser = releaser
            @released = false
          end

          def query(text, values = nil)
            raise "#{@pool.name}: query on a released connection" if @released

            @pool.run_query_on(@conn, text, values)
          end

          def release
            return if @released

            @released = true
            @pool.discard_connection
            @releaser.call
          end
        end

        # Interactive transaction holding the single DuckDB/MotherDuck connection lock.
        class Transaction
          def initialize(pool, conn, releaser)
            @pool = pool
            @conn = conn
            @releaser = releaser
            @terminal = nil
          end

          def query(text, values = nil)
            raise "#{@pool.name}: query on a finished transaction" if @terminal

            @pool.run_query_on(@conn, text, values)
          end

          def commit = finish('COMMIT')
          def rollback = finish('ROLLBACK')

          def release
            return if @terminal

            finish('ROLLBACK')
          rescue StandardError
            nil
          end

          private

          def finish(command)
            if @terminal && @terminal != command
              raise "#{@pool.name}: cannot #{command} a transaction closed by #{@terminal}"
            end
            return nil if @terminal

            @terminal = command
            run_finish(command)
          end

          def run_finish(command)
            @pool.run_control(@conn, command)
          rescue StandardError
            @pool.discard_connection
            raise
          ensure
            @releaser.call
          end
        end

        # Lifecycle, teardown, and analytics tracking helpers for DuckDB/MotherDuck pools.
        module ConnectionPoolLifecycle
          private

          def active_own_tx
            tx = Database.active_transaction
            tx if tx && @own_tx[tx]
          end

          def hold(purpose)
            raise "#{@name}: this pool has been ended" if @ended

            @current ||= tracked('connect') { @opener.call }
            releaser = @current[:lock].acquire(purpose, @timeout_ms)
            @connection ||= open_conn_or_release(releaser)
            [@connection, releaser]
          end

          def open_conn_or_release(releaser)
            tracked('connect') { @current[:instance].connect }
          rescue StandardError
            releaser.call
            raise
          end

          def begin_transaction(conn, releaser)
            run_control(conn, 'BEGIN')
            tx = Transaction.new(self, conn, releaser)
            @own_tx[tx] = true
            tx
          rescue StandardError
            discard_connection
            releaser.call
            raise
          end

          def close_opened_pool
            releaser = tracked('end') { @current[:lock].acquire('end()', @timeout_ms) }
            @ended = true
            teardown_resources(releaser)
          end

          def teardown_resources(releaser)
            failures = []
            collect_failure(failures) { disconnect_connection }
            collect_failure(failures) { tracked('end') { @current[:close]&.call } }
            raise failures.first unless failures.empty?
          ensure
            releaser.call
          end

          def collect_failure(failures)
            yield
          rescue StandardError => e
            failures << e
          end

          def disconnect_connection
            retiring = @connection
            @connection = nil
            tracked('disconnect') { retiring&.disconnect_sync }
          end

          def tracked(operation)
            yield
          rescue StandardError => e
            Analytics.track_bond_failure(bond: @bond, operation:, error: { name: e.class.name })
            raise
          end
        end

        # Serialized single-connection pool shared between embedded DuckDB and MotherDuck.
        class ConnectionPool
          include ConnectionPoolLifecycle

          attr_reader :name

          def initialize(name:, opener:, timeout_ms: DEFAULT_ACQUIRE_TIMEOUT_MS)
            @name = name
            @bond = name == 'DuckDB' ? 'database-duckdb' : 'database-motherduck'
            @opener = opener
            @timeout_ms = timeout_ms || DEFAULT_ACQUIRE_TIMEOUT_MS
            @own_tx = {}.compare_by_identity
            @current = nil
            @connection = nil
            @ended = false
          end

          def query(text, values = nil)
            active = active_own_tx
            return active.query(text, values) if active

            conn, releaser = hold('query')
            run_query_on(conn, text, values)
          ensure
            releaser&.call
          end

          def connect
            if active_own_tx
              raise "#{@name}: use the active transaction for queries before acquiring another connection"
            end

            conn, releaser = hold('connect()')
            LeasedConnection.new(self, conn, releaser)
          end

          def transaction
            raise "#{@name}: use withTransaction() to join an active transaction" if active_own_tx

            conn, releaser = hold('transaction()')
            begin_transaction(conn, releaser)
          end

          def end
            return nil if @ended
            return (@ended = true) && nil unless @current

            close_opened_pool
          end
          alias close end

          def stats
            lock = @current&.fetch(:lock, nil)
            { total: 1, idle: lock&.locked? ? 0 : 1, waiting: lock&.waiting || 0 }
          end

          def run_query_on(conn, text, values)
            params = values&.map { |v| DuckdbDialect.coerce_duckdb_param(v) }
            tracked('query') { Duckdb.run_duckdb_query(conn, text, params) }
          end

          def run_control(conn, command)
            tracked(command.downcase) { Duckdb.run_duckdb_query(conn, command) }
          end

          def discard_connection
            disconnect_connection
          rescue StandardError
            nil
          end
        end
      end
    end
  end
end
