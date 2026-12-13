# frozen_string_literal: true

require 'fileutils'
require_relative '../core/part2_bridge'

module Molecule
  module Core
    module AiTools
      module Backends
        # Uniform method/proc dispatch adapter for ExecutionBackend objects and hashes.
        module BackendAdapter
          class << self
            def project_root(backend)
              attr_value(backend, :project_root, :projectRoot).to_s
            end

            def host_fs?(backend)
              attr_value(backend, :host_fs, :hostFs) == true
            end

            def read_file(backend, path)
              invoke(backend, :read_file, :readFile, path)
            end

            def write_file(backend, path, content)
              invoke(backend, :write_file, :writeFile, path, content)
            end

            def delete_file(backend, path)
              invoke(backend, :delete_file, :deleteFile, path)
            end

            def read_dir(backend, path)
              invoke(backend, :read_dir, :readDir, path)
            end

            def run(backend, command, opts = nil)
              args = opts.nil? ? [command] : [command, opts]
              res = invoke(backend, :run, :run, *args)
              normalize_run_result(res)
            end

            def supports?(backend, snake, camel)
              return true if backend.respond_to?(snake) || backend.respond_to?(camel)

              backend.is_a?(Hash) && !Support.fetch_opt(backend, snake, camel).nil?
            end

            def invoke(backend, snake, camel, *)
              return backend.public_send(snake, *) if backend.respond_to?(snake)
              return backend.public_send(camel, *) if backend.respond_to?(camel)

              fn = Support.fetch_opt(backend, snake, camel)
              raise NoMethodError, "Backend does not implement #{snake}/#{camel}" unless fn.respond_to?(:call)

              fn.call(*)
            end

            def attr_value(backend, snake, camel)
              return backend.public_send(snake) if backend.respond_to?(snake)
              return backend.public_send(camel) if backend.respond_to?(camel)

              Support.fetch_opt(backend, snake, camel)
            end

            private

            def normalize_run_result(res)
              { stdout: Support.lookup(res, :stdout).to_s,
                stderr: Support.lookup(res, :stderr).to_s,
                exitCode: Support.fetch_opt(res, :exit_code, :exitCode, 1).to_i }
            end
          end
        end

        # Executes a local shell command in an isolated OS process group with output and time caps.
        class LocalProcessRunner
          MAX_OUTPUT_CHARS = 10 * 1024 * 1024
          FORCE_KILL_GRACE_SECONDS = 1.0

          def initialize(shell, command, cwd, timeout_ms)
            @shell = shell
            @command = command
            @cwd = cwd
            @timeout_s = timeout_ms / 1000.0
            @mutex = Mutex.new
            @stdout = +''
            @stderr = +''
            @stopped = nil
            @grouped = !Gem.win_platform?
          end

          def execute
            out_r, out_w = IO.pipe
            err_r, err_w = IO.pipe
            pid = spawn_process(out_w, err_w)
            [out_w, err_w].each(&:close)
            run_monitored(pid, out_r, err_r)
          rescue SystemCallError => e
            { stdout: '', stderr: e.message, exitCode: 1 }
          end

          private

          def spawn_process(out_w, err_w)
            opts = { in: File::NULL, out: out_w, err: err_w, chdir: @cwd }
            opts[:pgroup] = true if @grouped
            Process.spawn(@shell, '-c', @command, **opts)
          end

          def run_monitored(pid, out_r, err_r)
            readers = [spawn_reader(out_r, :stdout, pid), spawn_reader(err_r, :stderr, pid)]
            waiter = Thread.new { Process.waitpid2(pid) }
            wait_with_deadline(waiter, pid)
            code = collect_exit_code(waiter)
            readers.each(&:join)
            build_result(code)
          ensure
            [out_r, err_r].each { |io| io.close unless io.closed? }
          end

          def spawn_reader(io, channel, pid)
            Thread.new do
              io.set_encoding(Encoding::UTF_8, invalid: :replace, undef: :replace)
              read_stream(io, channel, pid)
            ensure
              io.close unless io.closed?
            end
          end

          def read_stream(io, channel, pid)
            loop do
              chunk = io.readpartial(16_384)
              append_output(channel, chunk, pid)
            end
          rescue IOError
            nil
          end

          def append_output(channel, chunk, pid)
            exceeded = @mutex.synchronize { record_chunk?(channel, chunk) }
            terminate_group(pid) if exceeded
          end

          def record_chunk?(channel, chunk)
            return false if @stopped
            return exceed_output_limit? if @stdout.length + @stderr.length + chunk.length > MAX_OUTPUT_CHARS

            (channel == :stdout ? @stdout : @stderr) << chunk
            false
          end

          def exceed_output_limit?
            @stderr << "\nCommand exceeded the 10 MB output limit."
            @stopped = :output
            true
          end

          def wait_with_deadline(waiter, pid)
            return unless waiter.join(@timeout_s).nil?

            timed_out = @mutex.synchronize { @stopped ? false : (@stopped = :timeout) }
            terminate_group(pid) if timed_out
          end

          def terminate_group(pid)
            signal_process(pid, 'TERM')
            sleep(FORCE_KILL_GRACE_SECONDS)
            signal_process(pid, 'KILL')
          end

          def signal_process(pid, sig)
            Process.kill(sig, @grouped ? -pid : pid)
          rescue Errno::ESRCH, Errno::EPERM
            nil
          end

          def collect_exit_code(waiter)
            _, status = waiter.value
            status.exitstatus || 1
          rescue SystemCallError
            1
          end

          def build_result(code)
            exit_code = @stopped == :timeout ? 124 : code
            exit_code = 1 if @stopped && @stopped != :timeout
            { stdout: @stdout, stderr: @stderr, exitCode: exit_code }
          end
        end

        # Local filesystem execution backend mirroring `backends/local.ts`.
        class LocalBackend
          attr_reader :project_root, :host_fs

          def initialize(project_root, shell)
            @project_root = project_root
            @host_fs = true
            @shell = shell
          end

          def read_file(path)
            File.read(path, encoding: Encoding::UTF_8)
          end

          def write_file(path, content)
            FileUtils.mkdir_p(File.dirname(path))
            File.write(path, content, encoding: Encoding::UTF_8)
            nil
          end

          def delete_file(path)
            File.unlink(path)
            nil
          end

          def read_dir(path)
            Dir.children(path).map do |name|
              full = File.join(path, name)
              { name:, type: File.directory?(full) ? 'directory' : 'file' }
            end
          end

          def run(command, opts = nil)
            cwd = Support.lookup(opts, :cwd) || @project_root
            timeout = compute_timeout_ms(opts)
            LocalProcessRunner.new(@shell, command, cwd, timeout).execute
          end

          private

          def compute_timeout_ms(opts)
            raw_timeout = Support.lookup(opts, :timeout)
            timeout = raw_timeout.is_a?(Numeric) && raw_timeout.positive? ? raw_timeout.to_f : 30_000.0
            budget = Support.fetch_opt(opts, :budget_ms, :budgetMs)
            budget.is_a?(Numeric) && budget.positive? ? [timeout, budget.to_f].min : timeout
          end
        end

        # Factory and shell resolution for the local execution backend.
        module Local
          class << self
            def command_shell
              @command_shell ||= detect_command_shell
            end

            def create_local_backend(project_root)
              LocalBackend.new(project_root, command_shell)
            end

            private

            def detect_command_shell
              ENV.fetch('PATH', '').split(File::PATH_SEPARATOR).each do |dir|
                next if dir.empty?

                candidate = File.join(dir, 'bash')
                return 'bash' if File.executable?(candidate) && !File.directory?(candidate)
              end
              'sh'
            end
          end
        end
      end
    end
  end
end
