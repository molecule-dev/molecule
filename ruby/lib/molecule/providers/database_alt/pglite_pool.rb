# frozen_string_literal: true

require_relative '../../bond'
require_relative '../../database'
require_relative 'connection_lock'

module Molecule
  module Providers
    module DatabaseAlt
      module Pglite
        DEFAULT_ACQUIRE_TIMEOUT_MS = 10_000

        # Dedicated connection checkout holding PGlite's single connection lock.
        class LeasedConnection
          def initialize(pool, inst, releaser)
            @pool = pool
            @inst = inst
            @releaser = releaser
            @released = false
          end

          def query(text, values = nil)
            raise 'PGlite: query on a released connection' if @released

            @pool.run_query_on(@inst, text, values)
          end

          def release
            return if @released

            @released = true
            @inst[:needs_rollback] = @inst[:db].in_transaction?
            @releaser.call
          end
        end

        # Interactive transaction holding PGlite's single connection lock.
        class Transaction
          def initialize(pool, inst, releaser)
            @pool = pool
            @inst = inst
            @releaser = releaser
            @outcome = nil
          end

          def query(text, values = nil)
            raise 'PGlite: query on a finished transaction' if @outcome

            @pool.run_query_on(@inst, text, values)
          end

          def commit = finish('COMMIT')
          def rollback = finish('ROLLBACK')

          def release
            return if @outcome

            finish('ROLLBACK')
          rescue StandardError => e
            Bond.logger.error('PGlite: rollback on transaction release() failed', { error: e })
          end

          private

          def finish(command)
            return nil if @outcome == command
            raise 'PGlite: transaction was rolled back' if @outcome && command == 'COMMIT'
            return nil if @outcome

            @outcome = command
            send_command(command)
          end

          def send_command(command)
            verify_commit_outcome(command, @inst[:db].exec(command))
          rescue StandardError => e
            @inst[:needs_rollback] = true
            Pglite.report_failure(command.downcase, e)
            raise
          ensure
            @releaser.call
          end

          def verify_commit_outcome(command, results)
            first = results.is_a?(Array) ? results.first : nil
            cmd = first && (first[:command] || first['command'])
            raise 'PGlite rolled back an aborted transaction during commit' if command == 'COMMIT' && cmd == 'ROLLBACK'
          end
        end

        # Internal lifecycle, locking, and query-result normalization helpers for Pglite::Pool.
        module PoolLifecycle
          private

          def active_own_tx
            tx = Database.active_transaction
            return nil unless tx && !@ended

            @tx_instances[tx].equal?(open_instance) ? tx : nil
          end

          def open_instance
            raise 'PGlite: this pool has been ended' if @ended

            @open_instance ||= tracked('connect') { acquire_backend }
          end

          def acquire_backend
            dir = Pglite.choose_data_dir(@config)
            db = @opener ? @opener.call(dir, @config) : raise("PGlite native backend not configured for #{dir}")
            { db:, lock: ConnectionLock.new(driver_name: 'PGlite'), data_dir: dir, needs_rollback: false }
          end

          def hold(purpose)
            inst = open_instance
            ensure_independent_checkout!(inst)
            releaser = tracked('acquire') { inst[:lock].acquire(purpose, @timeout) }
            cleanup_aborted_tx(inst, releaser) if inst[:needs_rollback]
            [inst, releaser]
          end

          def cleanup_aborted_tx(inst, releaser)
            inst[:db].exec('ROLLBACK')
            inst[:needs_rollback] = false
          rescue StandardError => e
            releaser.call
            Pglite.report_failure('rollback', e)
            raise
          end

          def ensure_independent_checkout!(inst)
            active = Database.active_transaction
            return unless active && @tx_instances[active].equal?(inst)

            raise 'PGlite: use pool.query() inside withTransaction(); nested checkouts would leave the transaction'
          end

          def standalone(purpose)
            inst, releaser = hold(purpose)
            result = yield(inst)
            raise 'Use pool.connect() or withTransaction() for a PGlite transaction' if inst[:db].in_transaction?

            result
          ensure
            inst[:needs_rollback] = inst[:db].in_transaction? if inst
            releaser&.call
          end

          def begin_tx(inst, releaser)
            inst[:db].exec('BEGIN')
            tx = Transaction.new(self, inst, releaser)
            @tx_instances[tx] = inst
            tx
          rescue StandardError => e
            inst[:needs_rollback] = true
            releaser.call
            Pglite.report_failure('begin', e)
            raise
          end

          def release_opened
            releaser = tracked('acquire') { @open_instance[:lock].acquire('end()', @timeout) }
            tracked('end') { @open_instance[:db].close unless @open_instance[:db].closed? }
            nil
          rescue StandardError
            @ended = false
            raise
          ensure
            releaser&.call
          end

          def to_query_result(res)
            return { rows: [], rowCount: nil, fields: [] } unless res

            sym = res.transform_keys(&:to_sym)
            fields = (sym[:fields] || []).map { |f| format_pg_field(f) }
            { rows: sym[:rows] || [], rowCount: sym[:rowCount], fields: }
          end

          def format_pg_field(field)
            f = field.transform_keys(&:to_sym)
            { name: f[:name], dataTypeID: f[:dataTypeID] }
          end

          def tracked(operation)
            yield
          rescue StandardError => e
            Pglite.report_failure(operation, e)
            raise
          end
        end

        # Serialized single-connection pool over a PGlite instance.
        class Pool
          include PoolLifecycle

          def initialize(config = {}, opener: nil)
            @config = config.transform_keys(&:to_sym)
            @timeout = @config[:acquireTimeoutMillis] || @config[:acquire_timeout_millis] || DEFAULT_ACQUIRE_TIMEOUT_MS
            @opener = opener
            @open_instance = nil
            @ended = false
            @tx_instances = {}.compare_by_identity
          end

          def data_dir = @open_instance&.fetch(:data_dir, nil)

          def query(text, values = nil)
            active = active_own_tx
            return active.query(text, values) if active

            standalone('query') { |inst| run_query_on(inst, text, values) }
          end

          def exec(sql)
            active = active_own_tx
            return active.query(sql) && nil if active

            standalone('exec') { |inst| tracked('exec') { inst[:db].exec(sql) } }
            nil
          end

          def connect
            inst, releaser = hold('connect()')
            LeasedConnection.new(self, inst, releaser)
          end

          def transaction
            inst, releaser = hold('transaction()')
            begin_tx(inst, releaser)
          end

          def end
            ensure_independent_checkout!(@open_instance) if @open_instance
            return nil if @ended

            @ended = true
            return nil unless @open_instance

            release_opened
          end
          alias close end

          def stats
            lock = @open_instance&.fetch(:lock, nil)
            { total: 1, idle: lock&.locked? ? 0 : 1, waiting: lock&.waiting || 0 }
          end

          def run_query_on(inst, text, values = nil)
            if values && !values.empty?
              to_query_result(tracked('query') { inst[:db].query(text, values) })
            else
              results = tracked('query') { inst[:db].exec(text) }
              to_query_result(results.is_a?(Array) ? results.last : results)
            end
          end
        end
      end
    end
  end
end
