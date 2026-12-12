# frozen_string_literal: true

require 'fileutils'
require 'securerandom'
require_relative '../../queue'
require_relative 'ffmpeg_command'
require_relative 'helpers'
require_relative 'job_store'
require_relative 'render_audio'

module Molecule
  module Utilities
    module AudioRender
      # Runs ffmpeg directly via Process.spawn or an injected spawn seam with timeout enforcement.
      module ProcessRunner
        module_function

        def run(ffmpeg_path, args, spawn_fn, timeout_ms)
          return run_native(ffmpeg_path, args, timeout_ms) unless spawn_fn

          run_injected(ffmpeg_path, args, spawn_fn, timeout_ms)
        end

        def run_native(ffmpeg_path, args, timeout_ms)
          pid = Process.spawn(ffmpeg_path, *args, in: File::NULL, out: File::NULL, err: File::NULL)
          wait_pid(pid, timeout_ms)
        rescue StandardError => e
          { error: Worker.describe_spawn_failure(e, ffmpeg_path) }
        end

        def wait_pid(pid, timeout_ms)
          deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + (timeout_ms / 1000.0)
          loop do
            _, status = Process.waitpid2(pid, Process::WNOHANG)
            return exit_result(status.exitstatus) if status
            return kill_timed_out(pid, timeout_ms) if Process.clock_gettime(Process::CLOCK_MONOTONIC) >= deadline

            sleep(0.01)
          end
        end

        def kill_timed_out(pid, timeout_ms)
          reap_process(pid)
          { exitCode: nil, error: "ffmpeg timed out after #{timeout_ms}ms" }
        end

        def reap_process(pid)
          Process.kill('KILL', pid)
          Process.waitpid2(pid)
        rescue SystemCallError
          nil
        end

        def exit_result(code)
          return { exitCode: code } if code&.zero?

          { exitCode: code, error: "ffmpeg exited with code #{code}" }
        end

        def run_injected(ffmpeg_path, args, spawn_fn, timeout_ms)
          child = spawn_fn.call(ffmpeg_path, args, { stdio: 'ignore' })
          await_child(child, ffmpeg_path, timeout_ms)
        rescue StandardError => e
          { error: Worker.describe_spawn_failure(e, ffmpeg_path) }
        end

        def await_child(child, ffmpeg_path, timeout_ms)
          queue = ::Queue.new
          wire_child_listeners(child, ffmpeg_path, queue)
          if child_timed_out?(queue, child, timeout_ms)
            return { exitCode: nil, error: "ffmpeg timed out after #{timeout_ms}ms" }
          end

          queue.pop
        end

        def wire_child_listeners(child, ffmpeg_path, queue)
          attach = child.respond_to?(:once) ? :once : :on
          child.public_send(attach, 'error') do |err|
            queue << { error: Worker.describe_spawn_failure(err, ffmpeg_path) }
          end
          child.public_send(attach, 'close') { |code| queue << exit_result(code) }
        end

        def child_timed_out?(queue, child, timeout_ms)
          deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + (timeout_ms / 1000.0)
          while queue.empty?
            if Process.clock_gettime(Process::CLOCK_MONOTONIC) >= deadline
              child.kill('SIGKILL') if child.respond_to?(:kill)
              return true
            end
            sleep(0.005)
          end
          false
        end
      end

      # Builds staged job contexts and commits terminal outcomes for audio render workers.
      module WorkerHelpers
        module_function

        def build_context(payload, opts)
          output = FfmpegCommand.sanitize_audio_path(Helpers.fetch(payload, :outputPath), 'outputPath')
          staged = File.join(File.dirname(output), ".#{File.basename(output)}.#{SecureRandom.uuid}.part")
          merged = resolve_worker_options(Helpers.fetch(payload, :options) || {}, Helpers.fetch(payload, :format))
          command = FfmpegCommand.build_ffmpeg_args(Helpers.fetch(payload, :session), merged, staged)
          { job_id: Helpers.fetch(payload, :jobId), output:, staged:, command:,
            ffmpeg_path: Worker.resolve_ffmpeg_path(Helpers.fetch(opts, :ffmpegPath)),
            spawn: Helpers.fetch(opts, :spawn),
            timeout_ms: Helpers.fetch(opts, :timeoutMs) || Worker::DEFAULT_TIMEOUT_MS }
        end

        def resolve_worker_options(options, format_override)
          format = format_override || Helpers.fetch(options, :format) || 'mp3'
          {
            format:, sampleRate: Helpers.fetch(options, :sampleRate) || 44_100,
            channels: Helpers.fetch(options, :channels) || 2,
            bitrate: Helpers.fetch(options, :bitrate) || (format == 'mp3' ? '192k' : nil),
            allowRemoteSources: Helpers.fetch(options, :allowRemoteSources).equal?(true)
          }
        end

        def publish_staged(staged, output)
          File.rename(staged, output)
          nil
        rescue StandardError
          'Unable to publish the rendered audio file.'
        end

        def commit_terminal(cfg, exit_code, error)
          finished_at = Time.now.utc
          args = cfg[:command][:args]
          if error
            JobStore.update_job(cfg[:job_id], { status: 'failed', error:, finishedAt: finished_at })
            return { jobId: cfg[:job_id], status: 'failed', exitCode: exit_code, error:, ffmpegArgs: args }.compact
          end
          JobStore.update_job(cfg[:job_id], { status: 'completed', finishedAt: finished_at })
          { jobId: cfg[:job_id], status: 'completed', outputPath: cfg[:output],
            exitCode: exit_code, ffmpegArgs: args }.compact
        end
      end

      # Queue worker consuming AudioRenderJobPayload messages and invoking ffmpeg.
      module Worker
        TERMINAL = %w[cancelled completed failed].freeze
        DEFAULT_TIMEOUT_MS = 600_000
        @running_mutex = Mutex.new
        @running_jobs = Set.new

        class << self
          def resolve_ffmpeg_path(explicit = nil)
            return explicit if explicit.is_a?(String) && !explicit.empty?

            from_env = ENV.fetch('FFMPEG_PATH', nil)
            return from_env if from_env.is_a?(String) && !from_env.empty?

            'ffmpeg'
          end

          def describe_spawn_failure(error, ffmpeg_path)
            if enoent_error?(error)
              return "ffmpeg not found at '#{ffmpeg_path}'. Install ffmpeg (e.g. `apt-get install -y ffmpeg`) " \
                     'or set the FFMPEG_PATH environment variable (or pass ffmpegPath) to its absolute path.'
            end

            error.is_a?(Exception) ? error.message : error.to_s
          end

          def process_audio_render_job(payload, process_options = {})
            cfg = WorkerHelpers.build_context(payload, process_options || {})
            early = check_skip_state(cfg[:job_id], cfg[:command][:args])
            return early if early

            execute_render(cfg)
          end

          def start_audio_render_worker(options = {})
            opts = options || {}
            queue_name = Helpers.fetch(opts, :queueName) || RenderAudio::DEFAULT_AUDIO_RENDER_QUEUE
            timeout_ms = Helpers.fetch(opts, :timeoutMs) || DEFAULT_TIMEOUT_MS
            Molecule::Queue.subscribe(queue_name, visibility_timeout: (timeout_ms / 1000.0) + 10) do |message|
              handle_queue_message(message, opts, timeout_ms)
            end
          end

          private

          def enoent_error?(error)
            error.is_a?(Errno::ENOENT) || (error.respond_to?(:code) && error.code == 'ENOENT')
          end

          def check_skip_state(job_id, args)
            @running_mutex.synchronize do
              current = JobStore.get_job(job_id)
              if current && TERMINAL.include?(current[:status])
                return { jobId: job_id, status: current[:status], ffmpegArgs: args }
              end
              return { jobId: job_id, status: 'processing', ffmpegArgs: args } if @running_jobs.include?(job_id)

              @running_jobs.add(job_id)
              nil
            end
          end

          def execute_render(cfg)
            JobStore.update_job(cfg[:job_id], { status: 'processing', startedAt: Time.now.utc })
            res = ProcessRunner.run(cfg[:ffmpeg_path], cfg[:command][:args], cfg[:spawn], cfg[:timeout_ms])
            finalize_render(cfg, res)
          ensure
            @running_mutex.synchronize { @running_jobs.delete(cfg[:job_id]) }
            FileUtils.rm_f(cfg[:staged])
          end

          def finalize_render(cfg, res)
            args = cfg[:command][:args]
            if JobStore.get_job(cfg[:job_id])&.dig(:status) == 'cancelled'
              return { jobId: cfg[:job_id], status: 'cancelled', exitCode: res[:exitCode], ffmpegArgs: args }.compact
            end

            error = res[:error] || WorkerHelpers.publish_staged(cfg[:staged], cfg[:output])
            WorkerHelpers.commit_terminal(cfg, res[:exitCode], error)
          end

          def handle_queue_message(message, opts, timeout_ms)
            body = message.body.is_a?(Hash) ? message.body : {}
            job_id = Helpers.fetch(body, :jobId)
            payload = body.merge(jobId: job_id && !job_id.empty? ? job_id : message.id)
            run_worker_payload(message, payload, opts, timeout_ms)
          end

          def run_worker_payload(message, payload, opts, timeout_ms)
            result = process_audio_render_job(payload, { ffmpegPath: Helpers.fetch(opts, :ffmpegPath),
                                                         spawn: Helpers.fetch(opts, :spawn), timeoutMs: timeout_ms })
            message.ack
            Helpers.fetch(opts, :onJobComplete)&.call(result)
          rescue StandardError => e
            handle_worker_crash(message, payload, opts, e)
          end

          def handle_worker_crash(message, payload, opts, err)
            JobStore.update_job(payload[:jobId], { status: 'failed', error: err.message, finishedAt: Time.now.utc })
            message.ack
            Helpers.fetch(opts, :onJobComplete)&.call({ jobId: payload[:jobId], status: 'failed',
                                                        error: err.message, ffmpegArgs: [] })
          end
        end
      end
    end
  end
end
