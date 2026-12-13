# frozen_string_literal: true

require 'monitor'
require_relative '../../logger'

module Molecule
  module Providers
    module Leadership
      # Wraps a dedicated PG::Connection to match the session client contract.
      class PgConnectionAdapter
        def initialize(connection)
          @connection = connection
          @listeners = Hash.new { |hash, key| hash[key] = [] }
        end

        def on(event, &block)
          @listeners[event.to_s] << block
        end

        def query(text, values = nil)
          result = values.nil? || values.empty? ? @connection.exec(text) : @connection.exec_params(text, values)
          { rows: result.to_a }
        rescue StandardError => e
          emit('error', e)
          raise
        end

        def end
          @connection.close unless @connection.finished?
          emit('end')
        end

        private

        def emit(event, *args)
          @listeners[event].each { |listener| listener.call(*args) }
        end
      end

      # Periodic heartbeat runner that wakes immediately on stop.
      class SessionHeartbeat
        def initialize(interval_ms, &beat)
          @interval = interval_ms / 1000.0
          @beat = beat
          @monitor = Monitor.new
          @signal = @monitor.new_cond
          @stopped = false
          @in_flight = false
          @thread = nil
        end

        def start
          @monitor.synchronize do
            return if @thread || @stopped

            @thread = Thread.new { run_loop }
          end
        end

        def stop
          thread = @monitor.synchronize do
            @stopped = true
            @signal.broadcast
            @thread.tap { @thread = nil }
          end
          thread.join if thread && thread != Thread.current
        end

        private

        def run_loop
          loop do
            break if wait_next

            tick
          end
        end

        def wait_next
          @monitor.synchronize do
            @signal.wait(@interval) unless @stopped
            @stopped
          end
        end

        def tick
          return if @stopped || @in_flight

          @in_flight = true
          @beat.call
        ensure
          @in_flight = false
        end
      end

      # One dedicated PostgreSQL connection holding one session advisory lock.
      class PgLeaderLockSession
        DEFAULT_HEARTBEAT_MS = 5_000
        IDLE_TIMEOUT_SQL = "SET idle_session_timeout = '15s'"
        TRY_LOCK_SQL = 'SELECT pg_try_advisory_lock($1) AS locked'
        UNLOCK_SQL = 'SELECT pg_advisory_unlock($1)'

        def initialize(client, lock_id, heartbeat_ms: DEFAULT_HEARTBEAT_MS)
          @client = client
          @lock_id = lock_id
          @monitor = Monitor.new
          @lost = false
          @configured = false
          @heartbeat = SessionHeartbeat.new(heartbeat_ms) { send_heartbeat }
          attach_listeners
        end

        def try_lock?
          return false if @lost

          configure_session unless @configured
          rows = run_query(TRY_LOCK_SQL, [@lock_id]).fetch(:rows, [])
          acquired = !@lost && locked_row?(rows.first)
          @heartbeat.start if acquired
          acquired
        end

        alias try_lock try_lock?

        def release
          @heartbeat.stop
          unlock_session unless @lost
          close_client
        end

        def on_lost(handler = nil, &block)
          callback = handler || block
          @monitor.synchronize { @lost_handler = callback }
          callback&.call if @lost
        end

        private

        def attach_listeners
          return unless @client.respond_to?(:on)

          @client.on('error') do |error|
            Molecule::Logger.warn('Leadership lock connection error', { error: })
            mark_lost
          end
          @client.on('end') { mark_lost }
        end

        def configure_session
          run_query(IDLE_TIMEOUT_SQL)
          @configured = true
        end

        def run_query(text, values = nil)
          values ? @client.query(text, values) : @client.query(text)
        rescue StandardError
          mark_lost
          close_client
          raise
        end

        def locked_row?(row)
          return false unless row.is_a?(Hash)

          val = row.key?(:locked) ? row[:locked] : row['locked']
          [true, 't'].include?(val)
        end

        def mark_lost
          callback = @monitor.synchronize do
            return if @lost

            @lost = true
            @lost_handler
          end
          @heartbeat.stop
          callback&.call
        end

        def send_heartbeat
          return if @lost

          run_query('SELECT 1')
        rescue StandardError => e
          Molecule::Logger.warn('Leadership heartbeat failed', { error: e })
        end

        def unlock_session
          run_query(UNLOCK_SQL, [@lock_id])
        rescue StandardError => e
          Molecule::Logger.debug('Leadership advisory unlock failed; the session end releases it', { error: e })
        end

        def close_client
          @client.end if @client.respond_to?(:end)
        rescue StandardError
          nil
        end
      end
    end
  end
end
