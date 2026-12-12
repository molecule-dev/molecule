# frozen_string_literal: true

require_relative '../../bond'
require_relative 'default'

module Molecule
  module Providers
    module Scheduler
      # Advisory lock hashing and hold-window math for PostgreSQL schedulers.
      module PostgresLockMath
        DEFAULT_LOCK_CLASS_ID = 8_675_311
        MISSING_URL = 'The PostgreSQL scheduler needs DATABASE_URL (or an explicit connectionString): ' \
                      'a per-task advisory lock is how one scheduled run happens across every API instance.'

        module_function

        def advisory_key_for_task(task_name)
          hash = 0x811c9dc5
          task_name.encode('UTF-16LE').unpack('v*').each do |unit|
            hash = ((hash ^ unit) * 0x01000193) & 0xffffffff
          end
          hash >> 1
        end

        def hold_window_ms(interval_ms)
          return 0 unless interval_ms.is_a?(Numeric) && interval_ms.finite? && interval_ms.positive?

          margin = (interval_ms * 0.1).floor.clamp(1, 250)
          [0, interval_ms - margin].max
        end
      end

      # Minimal PG::Connection adapter matching pg.Client query/end semantics.
      class PgClientAdapter
        def initialize(connection_string)
          require 'pg'
          @conn = PG.connect(connection_string)
        end

        def query(sql, params = [])
          result = @conn.exec_params(sql, params)
          { rows: result.map { |row| row.transform_keys(&:to_sym) } }
        end

        def end
          @conn.close unless @conn.finished?
        end
      end

      # Connection management helpers for PostgreSQL advisory lock sessions.
      module PostgresLockClient
        private

        def open_client
          return @client if @client

          conn_str = @options[:connectionString] || ENV.fetch('DATABASE_URL', nil)
          raise PostgresLockMath::MISSING_URL if conn_str.to_s.empty?

          @client = @options[:connect] ? @options[:connect].call(conn_str) : PgClientAdapter.new(conn_str)
        end

        def closed? = @mutex.synchronize { @closed }

        def discard_client(conn)
          @mutex.synchronize { @client = nil if @client.equal?(conn) }
          close_client(conn)
        end

        def close_client(conn)
          return unless conn

          conn.respond_to?(:end) ? conn.end : conn.close
        rescue StandardError => e
          Molecule::Bond.logger.debug('Scheduler lock connection close failed', { errorType: e.class.name })
        end

        def release_task_lock(conn, key, task_name)
          conn.query('SELECT pg_advisory_unlock($1, $2)', [@lock_class_id, key])
        rescue StandardError => e
          discard_client(conn)
          Molecule::Bond.logger.debug("Scheduler task '#{task_name}' lock release failed",
                                      { errorType: e.class.name })
        end

        def teardown_state
          @closed = true
          timers = @leases.values.grep(IntervalTimer)
          @leases.clear
          current = @client
          @client = nil
          [timers, current]
        end
      end

      # Per-task PostgreSQL session advisory lock held across a task's run and hold window.
      class PostgresTaskRunLock
        include PostgresLockClient

        def initialize(options = {})
          @options = options
          @lock_class_id = options[:lockClassId] || PostgresLockMath::DEFAULT_LOCK_CLASS_ID
          @client = nil
          @closed = false
          @leases = {}
          @mutex = Mutex.new
        end

        def run_exclusive?(task_name, run_proc = nil, hold_ms: 0, &block)
          work = run_proc || block
          key = PostgresLockMath.advisory_key_for_task(task_name)
          return false unless reserve_lease?(key)

          execute_locked?(task_name, key, work, hold_ms)
        ensure
          release_unset_lease(key) if key
        end
        alias run_exclusive run_exclusive?

        def close
          timers, current = @mutex.synchronize { teardown_state }
          timers.each(&:cancel)
          close_client(current)
          nil
        end

        private

        def reserve_lease?(key)
          @mutex.synchronize do
            return false if @closed || @leases.key?(key)

            @leases[key] = :pending
            true
          end
        end

        def release_unset_lease(key)
          @mutex.synchronize { @leases.delete(key) if @leases[key] == :pending }
        end

        def execute_locked?(task_name, key, work, hold_ms)
          conn = try_acquire(task_name, key)
          return false if conn == :skip

          if conn == :uncoordinated
            run_uncoordinated(task_name, work)
            return true
          end

          run_with_lease(conn, task_name, key, work, hold_ms)
        end

        def try_acquire(task_name, key)
          conn = open_client
          return :skip if closed?

          locked = fetch_advisory_lock?(conn, key)
          !closed? && locked ? conn : :skip
        rescue StandardError => e
          handle_lock_error(conn, task_name, e)
        end

        def fetch_advisory_lock?(conn, key)
          res = conn.query('SELECT pg_try_advisory_lock($1, $2) AS locked', [@lock_class_id, key])
          [true, 't'].include?(res[:rows]&.first&.[](:locked))
        end

        def handle_lock_error(conn, task_name, error)
          discard_client(conn) if conn
          return :skip if closed?
          return :uncoordinated if @options[:runUncoordinatedOnLockError]

          Molecule::Bond.logger.warn("Scheduler task '#{task_name}' skipped: lock unavailable",
                                     { errorType: error.class.name })
          :skip
        end

        def run_uncoordinated(task_name, work)
          Molecule::Bond.logger.warn("Scheduler task '#{task_name}' ran without a lock")
          work.call
          nil
        end

        def run_with_lease(conn, task_name, key, work, hold_ms)
          work.call
          schedule_unlock(conn, key, task_name, hold_ms)
          true
        rescue StandardError
          release_task_lock(conn, key, task_name)
          raise
        end

        def schedule_unlock(conn, key, task_name, hold_ms)
          hold = [0, hold_ms || 0].max
          return release_task_lock(conn, key, task_name) if !closed? && (!hold.finite? || hold.zero?)
          return if closed?

          timer = IntervalTimer.new(delay_ms: hold, interval_ms: 0) do
            release_task_lock(conn, key, task_name)
            @mutex.synchronize { @leases.delete(key) }
            false
          end
          @mutex.synchronize { @leases[key] = timer }
        end
      end
    end
  end
end
