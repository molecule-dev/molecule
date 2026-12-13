# frozen_string_literal: true

require 'time'
require_relative 'default'
require_relative 'postgresql_lock'

module Molecule
  module Providers
    module Scheduler
      # PostgreSQL-coordinated scheduler running each task once across instances.
      class Postgresql
        include TimerSchedulerHelpers

        def initialize(options = {})
          @options = options
          @stagger_ms = options.fetch(:staggerMs, 2000)
          validate_stagger!(@stagger_ms)
          @lock = build_lock
          @tasks = {}
          @active = Set.new
          @mutex = Mutex.new
          @started = false
          @task_index = 0
        end

        def stop
          previous = @mutex.synchronize { stop_locked }
          return nil unless previous

          close_previous_lock(previous)
          Molecule::Bond.logger.debug('Scheduler stopped')
          nil
        end

        private

        def build_lock
          @options[:lock] || PostgresTaskRunLock.new(
            connectionString: @options[:connectionString],
            lockClassId: @options[:lockClassId],
            runUncoordinatedOnLockError: @options[:runUncoordinatedOnLockError],
            connect: @options[:connect]
          )
        end

        def stop_locked
          return nil unless @started

          @started = false
          @tasks.each_value { |entry| stop_entry(entry) }
          previous = @lock
          @lock = build_lock
          previous
        end

        def close_previous_lock(previous)
          previous.close if previous.respond_to?(:close)
        rescue StandardError => e
          Molecule::Bond.logger.error("Scheduler lock cleanup failed: #{e.class.name}")
        end

        def handle_tick?(entry)
          run_lock = active_lock(entry)
          return false unless run_lock

          entry[:next_run_at] = (Time.now + (entry[:task][:intervalMs] / 1000.0)).utc.iso8601(3)
          run_task(entry, run_lock)
          !active_lock(entry).nil?
        end

        def active_lock(entry)
          @mutex.synchronize { @started && @tasks[entry[:task][:name]].equal?(entry) ? @lock : nil }
        end

        def run_task(entry, run_lock)
          name = entry[:task][:name]
          return skip_overlap(name) unless acquire_active?(entry, name)

          started_at = (Time.now.to_f * 1000).to_i
          ran = execute_under_lock(entry, name, run_lock)
        ensure
          release_active(entry, name, started_at, ran) if started_at
        end

        def execute_under_lock(entry, name, run_lock)
          ran = false
          hold_ms = PostgresLockMath.hold_window_ms(entry[:task][:intervalMs])
          run_lock.run_exclusive(name, hold_ms:) do
            ran = true
            invoke_locked_handler(entry)
          end
          ran
        rescue StandardError => e
          record_failure(entry, name, e)
          ran
        end

        def invoke_locked_handler(entry)
          entry[:task][:handler].call
          entry[:last_error] = nil
          entry[:last_success_at] = Time.now.utc.iso8601(3)
        end

        def record_failure(entry, name, error)
          entry[:last_error] = error.message
          Molecule::Bond.logger.error("Scheduler task '#{name}' failed: #{error.class.name}")
          entry[:total_failures] += 1
        end

        def release_active(entry, name, started_at, ran)
          @mutex.synchronize do
            entry[:is_running] = false
            @active.delete(name)
            return unless ran

            entry[:duration_ms] = (Time.now.to_f * 1000).to_i - started_at
            entry[:total_runs] += 1
            entry[:last_run_at] = Time.now.utc.iso8601(3)
          end
        end
      end
    end
  end
end
