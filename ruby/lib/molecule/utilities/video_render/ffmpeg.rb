# frozen_string_literal: true

require_relative 'helpers'

module Molecule
  module Utilities
    module VideoRender
      # Actionable error preserving the original spawn exception as cause.
      class SpawnError < StandardError
        attr_reader :cause_error

        def initialize(message, cause_error = nil)
          @cause_error = cause_error
          super(message)
        end
      end

      # EventEmitter-compatible stderr stream reader for spawned ffmpeg processes.
      class StderrStream
        def initialize
          @listeners = []
          @mutex = Mutex.new
        end

        def on(event, &block)
          @mutex.synchronize { @listeners << block } if event.to_s == 'data' && block
        end

        def emit_data(chunk)
          handlers = @mutex.synchronize { @listeners.dup }
          handlers.each { |handler| handler.call(chunk) }
        end
      end

      # Minimal child-process surface matching Node FfmpegProcess (stderr, on, kill).
      class SpawnedProcess
        attr_reader :stderr

        def initialize(pid, err_reader)
          @pid = pid
          @stderr = StderrStream.new
          @listeners = { 'close' => [], 'error' => [] }
          @mutex = Mutex.new
          @settled = false
          @result_event = nil
          start_monitors(err_reader)
        end

        def on(event, &block)
          return unless block

          replay = register_listener(event.to_s, block)
          block.call(replay[1]) if replay
        end

        def kill(signal = 'TERM')
          sig = signal.to_s.sub(/\ASIG/, '')
          Process.kill(sig, @pid)
          true
        rescue SystemCallError
          false
        end

        private

        def register_listener(name, block)
          @mutex.synchronize do
            return @result_event if @settled && @result_event[0] == name

            @listeners[name] << block if @listeners.key?(name)
            nil
          end
        end

        def start_monitors(err_reader)
          Thread.new { pump_stderr(err_reader) }
          Thread.new { await_exit }
        end

        def pump_stderr(err_reader)
          while (chunk = err_reader.readpartial(4096))
            @stderr.emit_data(chunk)
          end
        rescue IOError
          nil
        ensure
          err_reader.close unless err_reader.closed?
        end

        def await_exit
          _, status = Process.waitpid2(@pid)
          emit_once('close', status.exitstatus)
        rescue StandardError => e
          emit_once('error', e)
        end

        def emit_once(name, payload)
          handlers = @mutex.synchronize do
            return if @settled

            @settled = true
            @result_event = [name, payload]
            @listeners[name].dup
          end
          handlers.each { |handler| handler.call(payload) }
        end
      end

      # FFmpeg invocation seam, binary resolution, actionable errors, and stderr progress parsing.
      module Ffmpeg
        TIME_RE = /time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/
        @configured_binary_path = nil
        @active_runner = nil

        class << self
          def ffmpeg_binary_path=(path)
            @configured_binary_path = path
          end

          def ffmpeg_binary_path
            return @configured_binary_path if @configured_binary_path.is_a?(String) && !@configured_binary_path.empty?

            from_env = ENV.fetch('FFMPEG_PATH', nil)
            return from_env if from_env.is_a?(String) && !from_env.empty?

            'ffmpeg'
          end

          def to_actionable_spawn_error(error, binary_path)
            err = error.is_a?(Exception) ? error : StandardError.new(error.to_s)
            return err unless enoent?(err)

            SpawnError.new(
              "ffmpeg not found at '#{binary_path}'. Install ffmpeg (e.g. `apt-get install -y ffmpeg`) " \
              'or set the FFMPEG_PATH environment variable to its absolute path.',
              err
            )
          end

          def default_ffmpeg_runner(args)
            binary_path = ffmpeg_binary_path
            err_r, err_w = IO.pipe
            pid = spawn_binary(binary_path, args, err_r, err_w)
            err_w.close
            SpawnedProcess.new(pid, err_r)
          end

          def ffmpeg_runner
            @active_runner || method(:default_ffmpeg_runner)
          end

          def ffmpeg_runner=(runner)
            @active_runner = runner
          end

          def parse_ffmpeg_progress_seconds(chunk)
            matches = chunk.to_s.scan(TIME_RE)
            return nil if matches.empty?

            hours, minutes, seconds = matches.last.map(&:to_f)
            return nil unless hours.finite? && minutes.finite? && seconds.finite?

            Helpers.normalize_number((hours * 3600) + (minutes * 60) + seconds)
          end

          private

          def enoent?(err)
            err.is_a?(Errno::ENOENT) || (err.respond_to?(:code) && err.code == 'ENOENT')
          end

          def spawn_binary(binary_path, args, err_r, err_w)
            Process.spawn(binary_path, *args, in: File::NULL, out: File::NULL, err: err_w)
          rescue StandardError => e
            err_r.close unless err_r.closed?
            err_w.close unless err_w.closed?
            raise to_actionable_spawn_error(e, binary_path)
          end
        end
      end
    end
  end
end
