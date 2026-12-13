# frozen_string_literal: true

require 'securerandom'
require 'time'
require_relative '../../logger'
require_relative 'expression'

module Molecule
  module Providers
    module Cron
      # Cancellable timer thread that wakes on each scheduled cron occurrence.
      class CronTimer
        def initialize(expression, timezone, &on_tick)
          @expression = expression
          @timezone = timezone
          @on_tick = on_tick
          @mutex = Mutex.new
          @cv = ConditionVariable.new
          @running = false
          @thread = nil
        end

        def start
          @mutex.synchronize do
            return if @running

            @running = true
            @thread = Thread.new { run_loop }
          end
        end

        def stop
          @mutex.synchronize do
            @running = false
            @cv.broadcast
          end
        end

        def next_run(from: Time.now.utc)
          return nil unless @mutex.synchronize { @running }

          Expression.next_run(@expression, from:, timezone: @timezone)
        end

        private

        def run_loop
          loop do
            target = next_run
            break unless target && sleep_until?(target)

            @on_tick.call
          end
        end

        def sleep_until?(target)
          @mutex.synchronize do
            return false unless @running

            wait = target - Time.now.utc
            @cv.wait(@mutex, wait) if wait.positive?
            @running
          end
        end
      end

      # Tick execution, date-bound and overlap logic for NodeCron jobs.
      module NodeCronExecution
        private

        def parse_date(value)
          return nil if value.nil?
          return value.utc if value.is_a?(Time)

          Time.iso8601(value.to_s).utc
        end

        def execute_tick(record)
          return unless tick_allowed?(record)

          record[:running] = true
          record[:run_count] += 1
          record[:last_run] = Time.now.utc
          invoke_tick_handler(record)
        ensure
          finish_tick(record)
        end

        def tick_allowed?(record)
          return false if record[:status] != 'active'
          return false if limit_reached?(record)
          return false if record[:no_overlap] && record[:running]

          check_window?(record)
        end

        def check_window?(record)
          now = Time.now.utc
          return false if record[:start_date] && now < record[:start_date]
          return true unless record[:end_date] && now > record[:end_date]

          record[:status] = 'completed'
          record[:timer].stop
          false
        end

        def invoke_tick_handler(record)
          record[:handler].call
        rescue StandardError => e
          Molecule::Logger.error('Cron job handler threw — job stays scheduled for its next tick',
                                 { error: e, jobId: record[:id], name: record[:name] })
        end

        def finish_tick(record)
          record[:running] = false
          return unless limit_reached?(record)

          record[:status] = 'completed'
          record[:timer].stop
        end

        def limit_reached?(record)
          !record[:max_runs].nil? && record[:run_count] >= record[:max_runs]
        end

        def job_descriptor(record)
          job = { id: record[:id], name: record[:name], cron: record[:cron_expression],
                  status: record[:status], runCount: record[:run_count] }
          job[:lastRun] = record[:last_run] if record[:last_run]
          next_at = record[:timer].next_run
          job[:nextRun] = next_at if next_at
          job
        end
      end

      # In-process node-cron implementation of CronProvider.
      class NodeCron
        include NodeCronExecution

        def initialize(config = {})
          @default_timezone = config[:timezone]
          @jobs = {}
          @mutex = Mutex.new
        end

        def schedule(name, cron_expression, handler, options = nil)
          unless Expression.valid?(cron_expression)
            raise "Invalid cron expression for job '#{name}': \"#{cron_expression}\". " \
                  "Expected 5 or 6 space-separated fields (e.g. '0 3 * * *' or '*/10 * * * * *')."
          end

          record = build_record(name, cron_expression, handler, options || {})
          record[:timer].start
          execute_tick(record) if options&.dig(:runOnInit)
          @mutex.synchronize { @jobs[record[:id]] = record }
          record[:id]
        end

        def cancel(job_id)
          record = fetch_job!(job_id)
          record[:timer].stop
          @mutex.synchronize { @jobs.delete(job_id) }
          nil
        end

        def list
          @mutex.synchronize { @jobs.values.map { |record| job_descriptor(record) } }
        end

        def pause(job_id)
          record = fetch_job!(job_id)
          record[:timer].stop
          record[:status] = 'paused'
          nil
        end

        def resume(job_id)
          record = fetch_job!(job_id)
          if limit_reached?(record)
            record[:status] = 'completed'
            return nil
          end

          record[:timer].start
          record[:status] = 'active'
          nil
        end

        def run_now(job_id)
          record = fetch_job!(job_id)
          raise "Cron job #{job_id} reached its execution limit." if limit_reached?(record)

          record[:run_count] += 1
          record[:last_run] = Time.now.utc
          record[:handler].call
          nil
        ensure
          complete_if_limited(record) if record
        end

        def complete_if_limited(record)
          return unless limit_reached?(record)

          record[:status] = 'completed'
          record[:timer].stop
        end

        def close
          jobs = @mutex.synchronize { @jobs.values.tap { @jobs.clear } }
          jobs.each { |record| record[:timer].stop }
          nil
        end

        private

        def fetch_job!(job_id)
          @mutex.synchronize { @jobs[job_id] } || raise("Cron job not found: #{job_id}")
        end

        def build_record(name, cron_expression, handler, opts)
          tz = opts[:timezone] || @default_timezone
          record = {
            id: SecureRandom.uuid, name:, cron_expression:, handler:, status: 'active',
            last_run: nil, run_count: 0, max_runs: opts[:maxRuns], running: false,
            start_date: parse_date(opts[:startDate]), end_date: parse_date(opts[:endDate]),
            no_overlap: opts[:noOverlap] == true
          }
          record[:timer] = CronTimer.new(cron_expression, tz) { execute_tick(record) }
          record
        end
      end
    end
  end
end
