# frozen_string_literal: true

module Molecule
  module Providers
    module DatabaseAlt
      # FIFO lock serializing access to a single embedded database connection.
      class ConnectionLock
        def initialize(driver_name: 'DuckDB')
          @driver_name = driver_name
          @mutex = Mutex.new
          @cond = ConditionVariable.new
          @locked = false
          @holder = nil
          @waiters = []
        end

        def waiting
          @mutex.synchronize { @waiters.length }
        end

        def locked?
          @mutex.synchronize { @locked }
        end
        alias is_locked locked?

        def acquire(purpose, timeout_millis)
          @mutex.synchronize do
            return grant_immediately(purpose) unless @locked

            wait_in_queue(purpose, timeout_millis)
          end
        end

        private

        def grant_immediately(purpose)
          @locked = true
          @holder = purpose
          build_releaser
        end

        def wait_in_queue(purpose, timeout_millis)
          ticket = { granted: false }
          @waiters << ticket
          deadline = timeout_millis.to_f.positive? ? now_monotonic + (timeout_millis / 1000.0) : nil
          await_ticket(ticket, purpose, timeout_millis, deadline)
          @holder = purpose
          build_releaser
        end

        def await_ticket(ticket, purpose, timeout_millis, deadline)
          until ticket[:granted]
            remaining = deadline ? deadline - now_monotonic : nil
            if remaining && remaining <= 0
              @waiters.delete(ticket)
              raise timeout_message(purpose, timeout_millis)
            end
            @cond.wait(@mutex, remaining)
          end
        end

        def build_releaser
          released = false
          lambda do
            @mutex.synchronize do
              next if released

              released = true
              hand_off_lock
            end
          end
        end

        def hand_off_lock
          @holder = nil
          next_ticket = @waiters.shift
          if next_ticket
            next_ticket[:granted] = true
            @cond.broadcast
          else
            @locked = false
          end
        end

        def now_monotonic = Process.clock_gettime(Process::CLOCK_MONOTONIC)

        def timeout_message(purpose, timeout_millis)
          holder = @holder || 'operation'
          return pglite_timeout(purpose, timeout_millis, holder) if @driver_name == 'PGlite'

          "DuckDB: a #{purpose} waited #{timeout_millis} ms for the pool's single connection, " \
            "which is held by an open #{holder}. This pool serializes everything on one connection: " \
            'release() a connect()ed connection and commit()/rollback() a transaction before calling ' \
            'the pool or the store again, and run every statement of a transaction on its own query().'
        end

        def pglite_timeout(purpose, timeout_millis, holder)
          "PGlite: a #{purpose} waited #{timeout_millis} ms for the database's single connection, " \
            "which is held by an open #{holder}. PGlite has exactly one connection: release() a " \
            'connect()ed connection and commit()/rollback() a transaction before calling the pool ' \
            'or the store again, and run every statement of a transaction on its own conn.query().'
        end
      end
    end
  end
end
