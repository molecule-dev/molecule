# frozen_string_literal: true

require_relative 'errors'

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        # Streaming handle returned by E2B::Sandbox#spawn.
        # Only exposes #resize when spawned with a PTY so callers can feature-detect.
        class SpawnHandle
          def initialize(write_fn:, kill_fn:, resize_fn: nil)
            @write_fn = write_fn
            @kill_fn = kill_fn
            @mutex = Mutex.new
            @stdout_listeners = []
            @stderr_listeners = []
            @stdout_backlog = []
            @stderr_backlog = []
            @close_listeners = []
            @closed = false
            define_singleton_method(:resize) { |size| resize_fn.call(size) } if resize_fn
          end

          def write(data)
            @write_fn.call(data)
            nil
          rescue StandardError
            nil
          end

          def kill
            @kill_fn.call
            nil
          rescue StandardError
            nil
          end

          def on_stdout(callback = nil, &block) = subscribe(@stdout_listeners, @stdout_backlog, callback || block)
          def on_stderr(callback = nil, &block) = subscribe(@stderr_listeners, @stderr_backlog, callback || block)

          def on_close(callback = nil, &block)
            listener = callback || block
            already_closed = @mutex.synchronize do
              @close_listeners << listener
              @closed
            end
            listener.call if already_closed
            nil
          end

          def emit_stdout(data) = emit(@stdout_listeners, @stdout_backlog, data)
          def emit_stderr(data) = emit(@stderr_listeners, @stderr_backlog, data)

          def fire_close
            listeners = @mutex.synchronize do
              return if @closed

              @closed = true
              @close_listeners.dup
            end
            listeners.each(&:call)
            nil
          end

          private

          def emit(listeners, backlog, data)
            targets = @mutex.synchronize do
              if listeners.empty?
                backlog << data
                return
              end
              listeners.dup
            end
            targets.each { |fn| fn.call(data) }
          end

          def subscribe(listeners, backlog, listener)
            replay = @mutex.synchronize do
              listeners << listener
              listeners.length == 1 ? backlog.shift(backlog.length) : []
            end
            replay.each { |data| listener.call(data) }
            nil
          end
        end

        # Background handle waiter that avoids timer/thread leaks on settle races.
        class CommandWaiter
          def initialize(handle)
            @mutex = Mutex.new
            @cv = ConditionVariable.new
            @settled = false
            @succeeded = false
            @value = nil
            Thread.new { run_wait(handle) }
          end

          def await(timeout_ms = nil)
            deadline = timeout_ms ? monotonic_now + (timeout_ms.to_f / 1000.0) : nil
            @mutex.synchronize { wait_locked(deadline) }
          end

          private

          def monotonic_now = Process.clock_gettime(Process::CLOCK_MONOTONIC)

          def run_wait(handle)
            settle(true, Dispatch.invoke(handle, %i[wait]))
          rescue StandardError => e
            settle(false, e)
          end

          def settle(succeeded, value)
            @mutex.synchronize do
              @succeeded = succeeded
              @value = value
              @settled = true
              @cv.broadcast
            end
          end

          def wait_locked(deadline)
            until @settled
              return [:timeout, nil] unless wait_step?(deadline)
            end
            [@succeeded ? :ok : :error, @value]
          end

          def wait_step?(deadline)
            unless deadline
              @cv.wait(@mutex)
              return true
            end

            remaining = deadline - monotonic_now
            return false if remaining <= 0

            @cv.wait(@mutex, remaining)
            true
          end
        end

        # One-shot command execution and background handle waiting mixin for E2B::Sandbox.
        module SandboxProcess
          SETTLE_PROBE_MS = 1_500
          EXIT_REPORT_GRACE_MS = 2_000
          EXIT_CODE_UNKNOWN = 137

          def exec(command, opts = nil)
            norm = Dispatch.normalize_hash(opts)
            handle = call { |sbx| run_bg_command(sbx, command, norm) }
            format_exec_result(wait_for_command(handle))
          rescue StandardError => e
            recovered = Dispatch.extract_command_result(e)
            return recovered if recovered

            raise
          end

          private

          def run_bg_command(sbx, command, norm)
            run_opts = { background: true }
            run_opts[:cwd] = norm[:cwd] if norm[:cwd]
            timeout = Dispatch.pick_opt(norm, :timeout, :timeoutMs, :timeout_ms)
            run_opts[:timeoutMs] = timeout if timeout
            envs = Dispatch.pick_opt(norm, :env, :envs)
            run_opts[:envs] = envs if envs
            Dispatch.invoke(Dispatch.read_attr(sbx, :commands), %i[run], command, run_opts)
          end

          def run_command(cmd, timeout_ms)
            result = call do |sbx|
              Dispatch.invoke(Dispatch.read_attr(sbx, :commands), %i[run], cmd, { timeoutMs: timeout_ms })
            end
            format_exec_result(result)
          rescue StandardError => e
            recovered = Dispatch.extract_command_result(e)
            return recovered if recovered

            raise
          end

          def wait_for_command(handle)
            waiter = CommandWaiter.new(handle)
            status, value = waiter.await(@settle_probe_ms)
            return unwrap_wait(status, value) unless status == :timeout

            pid = Dispatch.read_attr(handle, :pid)
            return unwrap_wait(*waiter.await) if process_alive?(pid)

            grace_status, grace_value = waiter.await(@exit_report_grace_ms)
            return unwrap_wait(grace_status, grace_value) unless grace_status == :timeout

            fallback_gone_result(handle, pid)
          end

          def unwrap_wait(status, value) = status == :ok ? value : raise(value)

          def fallback_gone_result(handle, pid)
            code = Dispatch.read_attr(handle, :exitCode, :exit_code)
            stdout = Dispatch.read_attr(handle, :stdout).to_s
            stderr = Dispatch.read_attr(handle, :stderr).to_s
            return { stdout:, stderr:, exitCode: code } if code.is_a?(Numeric)

            note = "e2b: exit code unknown — the started process (pid #{pid}) is gone but its " \
                   'output stream is still held, so its real outcome cannot be observed; reporting failure'
            { stdout:, stderr: stderr.empty? ? note : "#{stderr}\n#{note}", exitCode: EXIT_CODE_UNKNOWN }
          end

          def process_alive?(pid)
            probe = call do |sbx|
              cmd = "kill -0 #{pid.to_i} 2>/dev/null && echo MOL_ALIVE || echo MOL_GONE"
              Dispatch.invoke(Dispatch.read_attr(sbx, :commands), %i[run], cmd, { timeoutMs: 10_000, background: true })
            end
            !Dispatch.read_attr(Dispatch.invoke(probe, %i[wait]), :stdout).to_s.include?('MOL_GONE')
          rescue StandardError
            true
          end

          def format_exec_result(result)
            {
              stdout: Dispatch.read_attr(result, :stdout).to_s,
              stderr: Dispatch.read_attr(result, :stderr).to_s,
              exitCode: Dispatch.read_attr(result, :exitCode, :exit_code).to_i
            }
          end
        end
      end
    end
  end
end
