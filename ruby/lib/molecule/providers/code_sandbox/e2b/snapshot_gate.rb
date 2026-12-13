# frozen_string_literal: true

require_relative 'errors'

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        # Executes snapshot callbacks on a dedicated worker thread so caller wait timeouts never
        # release the per-sandbox gate early.
        class SnapshotWorker
          def initialize(block, on_finish)
            @mutex = Mutex.new
            @cv = ConditionVariable.new
            @done = false
            @succeeded = false
            @value = nil
            Thread.new { execute(block, on_finish) }
          end

          def await(sandbox_id, deadline, clock)
            succeeded, value = wait_result(sandbox_id, deadline, clock)
            succeeded ? value : raise(value)
          end

          private

          def execute(block, on_finish)
            succeeded, value = invoke_safely(block)
            on_finish.call
            complete(succeeded, value)
          end

          def invoke_safely(block)
            [true, block.call]
          rescue StandardError => e
            [false, e]
          end

          def complete(succeeded, value)
            @mutex.synchronize do
              @succeeded = succeeded
              @value = value
              @done = true
              @cv.broadcast
            end
          end

          def wait_result(sandbox_id, deadline, clock)
            @mutex.synchronize do
              until @done
                remaining = deadline - clock.call
                raise TimeoutError, "Timed out waiting for snapshot of sandbox #{sandbox_id}" if remaining <= 0

                @cv.wait(@mutex, remaining)
              end
              [@succeeded, @value]
            end
          end
        end

        # Per-sandbox local coordination gate holding new SDK calls while this process snapshots
        # the same sandbox. Bounds caller waits to 60s without prematurely opening an unfinished gate.
        class SnapshotGate
          SNAPSHOT_WAIT_MS = 60_000

          def self.default = @default ||= new
          def self.reset! = default.reset!

          def initialize(wait_ms: SNAPSHOT_WAIT_MS, clock: nil)
            @wait_ms = wait_ms
            @clock = clock || -> { Process.clock_gettime(Process::CLOCK_MONOTONIC) }
            @mutex = Mutex.new
            @cv = ConditionVariable.new
            @in_flight = {}
            @listing_snapshots = Set.new
          end

          def reset!
            @mutex.synchronize do
              @in_flight.clear
              @listing_snapshots.clear
              @cv.broadcast
            end
          end

          def snapshots_settled(sandbox_id, timeout_ms: nil)
            after_snapshots(sandbox_id, timeout_ms:) { nil }
          end

          def after_snapshots(sandbox_id, timeout_ms: nil, &block)
            wait_for_clear(sandbox_id, timeout_ms)
            block.call
          end

          def observe_snapshot_listing
            seen = register_listing
            value = yield
            { value:, snapshotIds: seen.dup.freeze }
          ensure
            @mutex.synchronize { @listing_snapshots.delete(seen) } if seen
          end

          def with_snapshot_gate(sandbox_id, timeout_ms: nil, &block)
            token = claim_slot(sandbox_id, timeout_ms)
            worker = SnapshotWorker.new(block, -> { release_slot(sandbox_id, token) })
            worker.await(sandbox_id, @clock.call + wait_seconds(timeout_ms), @clock)
          end

          private

          def wait_seconds(timeout_ms) = (timeout_ms || @wait_ms).to_f / 1000.0

          def wait_for_clear(sandbox_id, timeout_ms)
            @mutex.synchronize do
              return unless @in_flight.key?(sandbox_id)

              wait_until_free_locked(sandbox_id, @clock.call + wait_seconds(timeout_ms))
            end
          end

          def claim_slot(sandbox_id, timeout_ms)
            @mutex.synchronize do
              wait_until_free_locked(sandbox_id, @clock.call + wait_seconds(timeout_ms)) if @in_flight.key?(sandbox_id)
              token = Object.new
              @in_flight[sandbox_id] = token
              @listing_snapshots.each { |ids| ids.add(sandbox_id) }
              token
            end
          end

          def wait_until_free_locked(sandbox_id, deadline)
            while @in_flight.key?(sandbox_id)
              remaining = deadline - @clock.call
              raise TimeoutError, "Timed out waiting for snapshot of sandbox #{sandbox_id}" if remaining <= 0

              @cv.wait(@mutex, remaining)
            end
          end

          def register_listing
            @mutex.synchronize do
              seen = Set.new(@in_flight.keys)
              @listing_snapshots.add(seen)
              seen
            end
          end

          def release_slot(sandbox_id, token)
            @mutex.synchronize do
              @in_flight.delete(sandbox_id) if @in_flight[sandbox_id].equal?(token)
              @cv.broadcast
            end
          end
        end
      end
    end
  end
end
