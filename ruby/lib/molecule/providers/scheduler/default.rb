# frozen_string_literal: true

require 'time'
require_relative '../../bond'

module Molecule
  module Providers
    module Scheduler
      # Cancellable background timer thread for periodic scheduler tasks.
      class IntervalTimer
        def initialize(delay_ms:, interval_ms:, &on_tick)
          @mutex = Mutex.new
          @cv = ConditionVariable.new
          @cancelled = false
          @thread = Thread.new { loop_ticks(delay_ms, interval_ms, on_tick) }
        end

        def cancel
          @mutex.synchronize do
            @cancelled = true
            @cv.broadcast
          end
        end

        private

        def loop_ticks(delay_ms, interval_ms, on_tick)
          return unless wait_ms?(delay_ms)

          loop do
            keep_going = on_tick.call
            break unless keep_going && wait_ms?(interval_ms)
          end
        end

        def wait_ms?(milliseconds)
          @mutex.synchronize do
            return false if @cancelled
            return true unless milliseconds.positive?

            @cv.wait(@mutex, milliseconds / 1000.0)
            !@cancelled
          end
        end
      end

      # Validation and status snapshot helpers shared by timer-based schedulers.
      module SchedulerStatus
        private

        def validate_stagger!(stagger_ms)
          return if stagger_ms.is_a?(Numeric) && stagger_ms.finite? && stagger_ms >= 0

          raise RangeError, 'The scheduler stagger must be nonnegative and finite'
        end

        def validate_interval!(interval_ms)
          return if interval_ms.is_a?(Numeric) && interval_ms.finite? && interval_ms.positive?

          raise RangeError, 'A scheduled task interval must be positive and finite'
        end

        def build_entry(task)
          {
            task:, timer: nil, last_run_at: nil, next_run_at: nil, is_running: false,
            last_error: nil, duration_ms: nil, total_runs: 0, total_failures: 0, last_success_at: nil
          }
        end

        def status_of(entry)
          {
            name: entry[:task][:name], lastRunAt: entry[:last_run_at], nextRunAt: entry[:next_run_at],
            isRunning: entry[:is_running], lastError: entry[:last_error], durationMs: entry[:duration_ms],
            totalRuns: entry[:total_runs], totalFailures: entry[:total_failures],
            lastSuccessAt: entry[:last_success_at], enabled: entry[:task][:enabled] != false
          }
        end
      end

      # Shared status, stagger and lifecycle helpers for timer-based schedulers.
      module TimerSchedulerHelpers
        include SchedulerStatus

        def schedule(task)
          validate_interval!(task[:intervalMs])
          @mutex.synchronize do
            existing = @tasks[task[:name]]
            stop_entry(existing) if existing
            entry = build_entry(task)
            @tasks[task[:name]] = entry
            schedule_if_started(entry)
          end
          nil
        end

        def unschedule?(name)
          @mutex.synchronize do
            entry = @tasks.delete(name)
            return false unless entry

            stop_entry(entry)
            true
          end
        end
        alias unschedule unschedule?

        def get_status(name)
          @mutex.synchronize do
            entry = @tasks[name]
            entry ? status_of(entry) : nil
          end
        end

        def all_statuses
          @mutex.synchronize { @tasks.values.map { |entry| status_of(entry) } }
        end
        alias get_all_statuses all_statuses

        def start
          count = @mutex.synchronize { start_all_locked }
          Molecule::Bond.logger.debug("Scheduler started with #{count} enabled task(s)") unless count.nil?
          nil
        end

        private

        def enabled_count = @tasks.values.count { |entry| entry[:task][:enabled] != false }

        def stop_entry(entry)
          entry[:timer]&.cancel
          entry[:timer] = nil
          entry[:next_run_at] = nil
        end

        def schedule_if_started(entry)
          return unless @started && entry[:task][:enabled] != false

          start_entry(entry, @task_index % [1, enabled_count].max)
          @task_index += 1
        end

        def start_all_locked
          return nil if @started

          @started = true
          @task_index = 0
          count = enabled_count
          @tasks.each_value do |entry|
            next if entry[:task][:enabled] == false

            start_entry(entry, @task_index % [1, count].max)
            @task_index += 1
          end
          count
        end

        def start_entry(entry, stagger_index)
          return if entry[:timer]

          delay = stagger_index * @stagger_ms
          entry[:next_run_at] = (Time.now + (delay / 1000.0)).utc.iso8601(3)
          entry[:timer] = IntervalTimer.new(delay_ms: delay, interval_ms: entry[:task][:intervalMs]) do
            handle_tick?(entry)
          end
        end

        def acquire_active?(entry, name)
          @mutex.synchronize do
            return false if @active.include?(name)

            @active.add(name)
            entry[:is_running] = true
            true
          end
        end

        def skip_overlap(name)
          Molecule::Bond.logger.warn("Scheduler task '#{name}' skipped: previous execution still running")
        end
      end

      # Default in-process scheduler provider with staggered periodic execution.
      class Default
        include TimerSchedulerHelpers

        def initialize(options = {})
          @stagger_ms = options.fetch(:staggerMs, 2000)
          validate_stagger!(@stagger_ms)
          @tasks = {}
          @active = Set.new
          @mutex = Mutex.new
          @started = false
          @task_index = 0
        end

        def stop
          @mutex.synchronize do
            @started = false
            @tasks.each_value { |entry| stop_entry(entry) }
          end
          Molecule::Bond.logger.debug('Scheduler stopped')
          nil
        end

        private

        def handle_tick?(entry)
          return false unless entry_active?(entry)

          entry[:next_run_at] = (Time.now + (entry[:task][:intervalMs] / 1000.0)).utc.iso8601(3)
          run_task(entry)
          entry_active?(entry)
        end

        def entry_active?(entry)
          @mutex.synchronize { @started && @tasks[entry[:task][:name]].equal?(entry) }
        end

        def run_task(entry)
          name = entry[:task][:name]
          return skip_overlap(name) unless acquire_active?(entry, name)

          started_at = (Time.now.to_f * 1000).to_i
          invoke_handler(entry, name)
        ensure
          release_active(entry, name, started_at) if started_at
        end

        def invoke_handler(entry, name)
          entry[:task][:handler].call
          entry[:last_error] = nil
          entry[:last_success_at] = Time.now.utc.iso8601(3)
        rescue StandardError => e
          entry[:last_error] = e.message
          Molecule::Bond.logger.error("Scheduler task '#{name}' failed: #{e.class.name}")
          entry[:total_failures] += 1
        end

        def release_active(entry, name, started_at)
          @mutex.synchronize do
            entry[:is_running] = false
            @active.delete(name)
            entry[:duration_ms] = (Time.now.to_f * 1000).to_i - started_at
            entry[:total_runs] += 1
            entry[:last_run_at] = Time.now.utc.iso8601(3)
          end
        end
      end
    end
  end
end
