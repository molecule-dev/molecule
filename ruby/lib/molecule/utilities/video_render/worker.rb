# frozen_string_literal: true

require 'fileutils'
require 'securerandom'
require_relative 'build_ffmpeg_args'
require_relative 'ffmpeg'
require_relative 'helpers'
require_relative 'job_store'

module Molecule
  module Utilities
    module VideoRender
      # Drives a single ffmpeg child process with progress streaming, cancellation polling, and timeout.
      class ChildExecution
        RENDER_TIMEOUT_MS = 600_000
        CANCEL_POLL_S = 0.05

        def initialize(child, job_store, job_id, duration)
          @child = child
          @job_store = job_store
          @job_id = job_id
          @duration = duration.zero? ? 1 : duration
          @queue = ::Queue.new
          @stderr_tail = +''
          @progress = 0
        end

        def run(timeout_ms = RENDER_TIMEOUT_MS)
          wire_stderr
          wire_lifecycle
          await_completion(timeout_ms)
        end

        private

        def wire_stderr
          return unless @child.stderr

          @child.stderr.on('data') { |chunk| handle_stderr_chunk(chunk) }
        end

        def handle_stderr_chunk(chunk)
          text = @stderr_tail + chunk.to_s
          @stderr_tail = text.length > 128 ? text[-128, 128] : text
          seconds = Ffmpeg.parse_ffmpeg_progress_seconds(text)
          return if seconds.nil?

          @progress = (seconds.to_f / @duration).clamp(@progress, 1)
          patch_progress(@progress)
        end

        def patch_progress(value)
          JobStore.with_job_status(@job_store, @job_id) do
            @job_store.patch(@job_id, { progress: value }) if @job_store.get(@job_id)&.dig(:status) == 'rendering'
          end
        rescue StandardError
          nil
        end

        def wire_lifecycle
          @child.on('error') { |err| @queue << [:error, err.message] }
          @child.on('close') { |code| @queue << [:close, code] }
        end

        def await_completion(timeout_ms)
          deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + (timeout_ms / 1000.0)
          timed_out = timed_out_waiting?(deadline)
          kind, payload = @queue.pop
          interpret_outcome(kind, payload, timed_out, timeout_ms)
        end

        def timed_out_waiting?(deadline)
          while @queue.empty?
            if Process.clock_gettime(Process::CLOCK_MONOTONIC) >= deadline
              safe_kill('SIGKILL')
              return true
            end

            check_cancelled
            sleep(CANCEL_POLL_S)
          end
          false
        end

        def check_cancelled
          safe_kill('SIGTERM') if @job_store.get(@job_id)&.dig(:status) == 'cancelled'
        rescue StandardError
          nil
        end

        def safe_kill(signal)
          @child.kill(signal)
        rescue StandardError
          nil
        end

        def interpret_outcome(kind, payload, timed_out, timeout_ms)
          return payload if kind == :error
          return "ffmpeg timed out after #{timeout_ms}ms" if timed_out

          payload&.zero? ? nil : "ffmpeg exited with code #{payload}"
        end
      end

      # Worker consuming RenderJobMessage payloads and invoking ffmpeg.
      module Worker
        @running_mutex = Mutex.new
        @running_by_store = {}.compare_by_identity

        class << self
          def process_render_job(message, deps = {})
            job_store = Helpers.fetch(deps, :jobStore) || JobStore.job_store
            runner = Helpers.fetch(deps, :ffmpegRunner) || Ffmpeg.ffmpeg_runner
            job_id = Helpers.fetch(message, :jobId)
            claimed, initial = claim_job(job_store, job_id)
            return initial unless claimed

            run_claimed_job(message, job_store, runner, job_id)
          end

          private

          def active_set(store)
            @running_mutex.synchronize { @running_by_store[store] ||= Set.new }
          end

          def claim_job(store, job_id)
            active = active_set(store)
            JobStore.with_job_status(store, job_id) do
              status = store.get(job_id)
              next [false, status] if status && (JobStore.terminal?(status) || active.include?(job_id))

              next_status = store.patch(job_id, { status: 'rendering', startedAt: Time.now.utc, progress: 0 })
              active.add(job_id)
              [true, next_status]
            end
          end

          def run_claimed_job(message, store, runner, job_id)
            destination = Helpers.fetch(Helpers.fetch(message, :options), :outputPath)
            staged, error = execute_ffmpeg(message, destination, store, runner, job_id)
            commit_result(store, job_id, staged, destination, error)
          ensure
            active_set(store).delete(job_id)
            FileUtils.rm_f(staged) if staged
          end

          def execute_ffmpeg(message, destination, store, runner, job_id)
            Validators.assert_safe_path(destination, 'options.outputPath')
            staged = File.join(File.dirname(destination), ".#{File.basename(destination)}.#{SecureRandom.uuid}.part")
            argv = BuildFfmpegArgs.build_ffmpeg_args(staged_message(message, staged))
            child = runner.call(argv)
            duration = Helpers.fetch(Helpers.fetch(message, :timeline), :duration) || 1
            [staged, ChildExecution.new(child, store, job_id, duration).run]
          rescue StandardError => e
            [staged, e.message || 'Unable to render video.']
          end

          def staged_message(message, staged)
            opts = Helpers.fetch(message, :options).merge(outputPath: staged)
            message.merge(options: opts)
          end

          def commit_result(store, job_id, staged, destination, error)
            JobStore.with_job_status(store, job_id) do
              snapshot = store.get(job_id)
              next snapshot if snapshot&.dig(:status) == 'cancelled'

              final_error = error || publish_output(staged, destination)
              write_terminal(store, job_id, destination, final_error)
            end
          end

          def publish_output(staged, destination)
            return nil unless staged

            File.rename(staged, destination)
            nil
          rescue StandardError
            'Unable to publish the rendered video file.'
          end

          def write_terminal(store, job_id, destination, error)
            finished_at = Time.now.utc
            return store.patch(job_id, { status: 'failed', error:, finishedAt: finished_at }) if error

            store.patch(job_id, { status: 'completed', progress: 1, outputUrl: destination, finishedAt: finished_at })
          end
        end
      end
    end
  end
end
