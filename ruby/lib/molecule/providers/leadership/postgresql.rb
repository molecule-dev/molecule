# frozen_string_literal: true

require 'monitor'
require_relative 'lock'
require_relative '../../logger'

module Molecule
  module Providers
    module Leadership
      # Opens dedicated PostgreSQL advisory-lock sessions for leadership election.
      module Factory
        MISSING_URL_ERROR = 'Instance leadership needs DATABASE_URL (or an explicit connectionString): ' \
                            'a PostgreSQL session advisory lock is how one API instance is elected ' \
                            'leader across every Machine.'

        module_function

        def create_postgres_lock_factory(lock_id: nil, connection_string: nil, ssl: nil, connect: nil, **compat)
          resolved_lock_id = lock_id.nil? ? compat.fetch(:lockId) : lock_id
          configured_url = connection_string || compat[:connectionString]
          dialer = connect || method(:default_connect)
          lambda do
            url = configured_url || ENV.fetch('DATABASE_URL', nil)
            raise MISSING_URL_ERROR if url.to_s.empty?

            PgLeaderLockSession.new(dialer.call(url, ssl), resolved_lock_id)
          end
        end

        def default_connect(connection_string, _ssl = nil)
          require 'pg'
          conn = PG.connect(connection_string, connect_timeout: 10)
          conn.type_map_for_results = PG::BasicTypeMapForResults.new(conn)
          conn.exec("SET statement_timeout = '5s'")
          PgConnectionAdapter.new(conn)
        end
      end

      # One-shot retry timer that cancels cleanly on promotion or release.
      class RetryTimer
        def initialize
          @monitor = Monitor.new
          @signal = @monitor.new_cond
          @cancelled = false
          @thread = nil
        end

        def schedule(delay_ms, &action)
          @monitor.synchronize do
            return if @cancelled || @thread

            @thread = Thread.new { wait_and_run(delay_ms / 1000.0, action) }
          end
        end

        def cancel
          thread = @monitor.synchronize do
            @cancelled = true
            @signal.broadcast
            @thread.tap { @thread = nil }
          end
          thread.join if thread && thread != Thread.current
        end

        def reset_cancel
          @monitor.synchronize { @cancelled = false }
        end

        private

        def wait_and_run(seconds, action)
          should_run = @monitor.synchronize do
            @signal.wait(seconds) unless @cancelled
            @thread = nil
            !@cancelled
          end
          action.call if should_run
        end
      end

      # Internal state transitions, loss handling, and retry scheduling for Postgresql leadership.
      module Transitions
        private

        def try_acquire
          return unless begin_attempt?

          perform_attempt
        rescue StandardError => e
          handle_attempt_error(e)
        ensure
          @monitor.synchronize { @attempt_in_flight = false }
        end

        def begin_attempt?
          @monitor.synchronize do
            return false if @released || @leader || @attempt_in_flight || !@acquire_options

            @attempt_in_flight = true
          end
        end

        def perform_attempt
          session = ensure_session
          return schedule_retry unless session.try_lock?

          promote_leader
        end

        def ensure_session
          return @session if @session

          opened = @create_session.call
          opened.on_lost { handle_session_lost }
          @monitor.synchronize { @session = opened }
        end

        def handle_session_lost
          was_leader, callback = @monitor.synchronize do
            prev = @leader
            @leader = false
            @session = nil
            [prev, callback_for(:on_lost, :onLost)]
          end
          notify_lost(callback) if was_leader
          schedule_retry
        end

        def notify_lost(callback)
          Molecule::Logger.warn('Lost platform leadership — stopping singleton subsystems',
                                { retryMs: current_retry_ms })
          invoke(callback, 'Leader-lost shutdown failed')
        end

        def promote_leader
          callback = @monitor.synchronize do
            return if @released

            @leader = true
            callback_for(:on_acquired, :onAcquired)
          end
          reset_timer_after_acquire
          Molecule::Logger.info('Acquired platform leadership — starting singleton subsystems', { lockId: @lock_id })
          invoke(callback, 'Leader-only startup failed')
        end

        def reset_timer_after_acquire
          @timer.cancel
          @timer.reset_cancel unless @released
        end

        def handle_attempt_error(error)
          Molecule::Logger.warn('Leadership lock attempt failed (will retry)', { error:, retryMs: current_retry_ms })
          stale = @monitor.synchronize { @session.tap { @session = nil } }
          release_silently(stale)
          schedule_retry
        end

        def release_silently(stale)
          stale&.release
        rescue StandardError
          nil
        end

        def schedule_retry
          @timer.schedule(current_retry_ms) { try_acquire } unless @released
        end

        def callback_for(snake, camel) = @acquire_options && (@acquire_options[snake] || @acquire_options[camel])
        def current_retry_ms = Postgresql.resolve_retry_ms(@retry_ms)

        def invoke(callback, failure_message)
          callback&.call
        rescue StandardError => e
          Molecule::Logger.error(failure_message, { error: e })
        end
      end

      # Instance-leadership state machine with demotion on loss and bounded retry.
      class Postgresql
        include Transitions

        DEFAULT_LOCK_ID = 8_675_310
        DEFAULT_RETRY_MS = 2_000
        MIN_RETRY_MS = 50

        def self.default
          new(create_session: Factory.create_postgres_lock_factory(lock_id: DEFAULT_LOCK_ID),
              lock_id: DEFAULT_LOCK_ID)
        end

        def self.resolve_retry_ms(retry_ms)
          raw = retry_ms.respond_to?(:call) ? retry_ms.call : retry_ms
          value = raw.is_a?(Numeric) && raw.to_f.finite? ? raw : DEFAULT_RETRY_MS
          [MIN_RETRY_MS, value].max
        end

        def initialize(create_session: nil, retry_ms: nil, lock_id: nil, **compat)
          @create_session = create_session || compat.fetch(:createSession)
          @retry_ms = retry_ms.nil? ? compat[:retryMs] : retry_ms
          @lock_id = lock_id.nil? ? compat.fetch(:lockId, 0) : lock_id
          @monitor = Monitor.new
          @timer = RetryTimer.new
          @leader = false
          @released = false
          @attempt_in_flight = false
          @session = nil
          @acquire_options = nil
        end

        def leader? = @monitor.synchronize { @leader }
        alias is_leader leader?

        def state
          @monitor.synchronize do
            return 'stopped' if @released

            @leader ? 'leader' : 'follower'
          end
        end

        def acquire(options = {})
          should_start = @monitor.synchronize do
            return if @leader || @session || @released

            @acquire_options = options
            true
          end
          try_acquire if should_start
          nil
        end

        def release
          current = @monitor.synchronize do
            @released = true
            @leader = false
            @session.tap { @session = nil }
          end
          @timer.cancel
          current&.release
          nil
        end
      end
    end
  end
end
