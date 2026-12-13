# frozen_string_literal: true

require 'time'
require_relative '../../bond'

module Molecule
  module Providers
    module Scheduler
      # Cloudflare Workers scheduler driven externally via run_due_tasks().
      class Cloudflare
        def initialize(options = {})
          @respect_interval = options[:respectIntervalWithinIsolate] == true
          @tasks = {}
          @started = false
          @sweeping = false
        end

        def schedule(task)
          @tasks[task[:name]] = {
            task:, last_run_at: nil, is_running: false, last_error: nil,
            duration_ms: nil, total_runs: 0, total_failures: 0, last_success_at: nil
          }
          nil
        end

        def unschedule?(name)
          !@tasks.delete(name).nil?
        end
        alias unschedule unschedule?

        def get_status(name)
          entry = @tasks[name]
          entry ? to_status(entry) : nil
        end

        def all_statuses = @tasks.values.map { |entry| to_status(entry) }
        alias get_all_statuses all_statuses

        def start
          @started = true
          nil
        end

        def stop
          @started = false
          nil
        end

        def run_due_tasks
          unless @started
            Molecule::Bond.logger.warn('Cloudflare scheduler: runDueTasks() called before start(); nothing ran')
            return []
          end

          return get_all_statuses if @sweeping

          sweep_tasks
        end

        private

        def sweep_tasks
          @sweeping = true
          now = Time.now.to_f * 1000
          @tasks.each_value do |entry|
            break unless @started
            next unless runnable?(entry, now)

            run_task(entry)
          end
          get_all_statuses
        ensure
          @sweeping = false
        end

        def runnable?(entry, now)
          task = entry[:task]
          return false if task[:enabled] == false || !@tasks[task[:name]].equal?(entry)
          return true unless @respect_interval && entry[:last_run_at]

          (now - (Time.iso8601(entry[:last_run_at]).to_f * 1000)) >= task[:intervalMs]
        end

        def run_task(entry)
          name = entry[:task][:name]
          if entry[:is_running]
            Molecule::Bond.logger.warn("Scheduler task '#{name}' skipped: previous execution still running")
            return
          end

          execute_entry(entry, name)
        end

        def execute_entry(entry, name)
          entry[:is_running] = true
          started_at = Process.clock_gettime(Process::CLOCK_MONOTONIC)
          invoke_handler(entry, name)
        ensure
          finish_entry(entry, started_at)
        end

        def invoke_handler(entry, name)
          entry[:task][:handler].call
          entry[:last_error] = nil
          entry[:last_success_at] = Time.now.utc.iso8601(3)
        rescue StandardError => e
          entry[:last_error] = e.class.name
          Molecule::Bond.logger.error("Scheduler task '#{name}' failed: #{entry[:last_error]}")
          entry[:total_failures] += 1
        end

        def finish_entry(entry, started_at)
          entry[:is_running] = false
          entry[:duration_ms] = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - started_at) * 1000).floor
          entry[:total_runs] += 1
          entry[:last_run_at] = Time.now.utc.iso8601(3)
        end

        def to_status(entry)
          {
            name: entry[:task][:name], lastRunAt: entry[:last_run_at], nextRunAt: nil,
            isRunning: entry[:is_running], lastError: entry[:last_error], durationMs: entry[:duration_ms],
            totalRuns: entry[:total_runs], totalFailures: entry[:total_failures],
            lastSuccessAt: entry[:last_success_at], enabled: entry[:task][:enabled] != false
          }
        end
      end
    end
  end
end
