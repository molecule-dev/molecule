# frozen_string_literal: true

require_relative 'errors'
require_relative 'sandbox_process'

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        # Early-event buffering and close-watcher helpers for SandboxSpawn.
        module SpawnBridge
          module_function

          def emit_pty_data(box, data)
            raw = data.is_a?(String) ? data.dup : data.pack('C*')
            text = raw.force_encoding(Encoding::UTF_8)
            box[:handle] ? box[:handle].emit_stdout(text) : (box[:early] ||= []) << text
          end

          def route_pipe_event(box, channel, data)
            handle = box[:handle]
            return (box[:early] ||= []) << [channel, data] unless handle

            channel == :out ? handle.emit_stdout(data) : handle.emit_stderr(data)
          end

          def attach_handle(box, spawn_handle)
            box[:handle] = spawn_handle
            Array(box[:early]).each do |item|
              item.is_a?(Array) ? route_pipe_event(box, item[0], item[1]) : spawn_handle.emit_stdout(item)
            end
          end

          def watch_close(native, spawn_handle)
            Thread.new do
              Dispatch.invoke(native, %i[wait])
            rescue StandardError
              nil
            ensure
              spawn_handle.fire_close
            end
          end
        end

        # Streaming process and PTY spawning mixin for E2B::Sandbox.
        module SandboxSpawn
          DEFAULT_SPAWN_TIMEOUT_MS = 60 * 60 * 1000
          DEFAULT_PTY_TIMEOUT_MS = 60 * 60 * 1000

          PTY_LAUNCH_SCRIPT =
            'mol_pty_command="$MOL_CODE_SANDBOX_PTY_COMMAND"; ' \
            "unset MOL_CODE_SANDBOX_PTY_COMMAND; exec /bin/sh -c \"$mol_pty_command\"\n"

          def spawn(command, opts = nil)
            norm = Dispatch.normalize_hash(opts)
            pty_size = norm[:pty]
            pty_size ? spawn_pty(command, norm, pty_size) : spawn_pipes(command, norm)
          end

          private

          def spawn_pty(command, norm, pty_size)
            pty = Dispatch.read_attr(@sbx, :pty)
            raise Error, 'E2B SDK build does not expose a pty module; cannot spawn a terminal' unless pty

            box = { handle: nil }
            native = create_pty_process(pty, command, norm, pty_size, box)
            pid = Dispatch.read_attr(native, :pid)
            send_pty_startup(pty, pid)
            build_pty_spawn_handle(pty, native, pid, box)
          end

          def create_pty_process(pty, command, norm, pty_size, box)
            size = Dispatch.normalize_hash(pty_size)
            envs = (Dispatch.pick_opt(norm, :env, :envs) || {}).merge('MOL_CODE_SANDBOX_PTY_COMMAND' => command)
            opts = {
              cols: size[:cols], rows: size[:rows], envs:,
              timeoutMs: Dispatch.pick_opt(norm, :timeout, :timeoutMs) || DEFAULT_PTY_TIMEOUT_MS,
              onData: ->(data) { SpawnBridge.emit_pty_data(box, data) }
            }
            opts[:cwd] = norm[:cwd] if norm[:cwd]
            gate_call { Dispatch.invoke(pty, %i[create], opts) }
          end

          def send_pty_startup(pty, pid)
            gate_call { Dispatch.invoke(pty, %i[send_input sendInput], pid, PTY_LAUNCH_SCRIPT.b) }
          rescue StandardError
            cleanup_pty(pty, pid)
            raise
          end

          def cleanup_pty(pty, pid)
            gate_call { Dispatch.invoke(pty, %i[kill], pid) }
          rescue StandardError
            nil
          end

          def build_pty_spawn_handle(pty, native, pid, box)
            spawn_handle = SpawnHandle.new(
              write_fn: ->(data) { gate_call { Dispatch.invoke(pty, %i[send_input sendInput], pid, data.to_s.b) } },
              kill_fn: -> { gate_call { Dispatch.invoke(pty, %i[kill], pid) } },
              resize_fn: ->(sz) { best_effort_resize(pty, pid, sz) }
            )
            SpawnBridge.attach_handle(box, spawn_handle)
            SpawnBridge.watch_close(native, spawn_handle)
            spawn_handle
          end

          def best_effort_resize(pty, pid, size)
            gate_call { Dispatch.invoke(pty, %i[resize], pid, size) }
          rescue StandardError
            nil
          end

          def spawn_pipes(command, norm)
            box = { handle: nil }
            native = call { |sbx| run_pipe_command(sbx, command, norm, box) }
            spawn_handle = SpawnHandle.new(
              write_fn: ->(data) { gate_call { Dispatch.invoke(native, %i[send_stdin sendStdin], data) } },
              kill_fn: -> { gate_call { Dispatch.invoke(native, %i[kill]) } }
            )
            SpawnBridge.attach_handle(box, spawn_handle)
            SpawnBridge.watch_close(native, spawn_handle)
            spawn_handle
          end

          def run_pipe_command(sbx, command, norm, box)
            Dispatch.invoke(Dispatch.read_attr(sbx, :commands), %i[run], command, pipe_opts(norm, box))
          end

          def pipe_opts(norm, box)
            opts = {
              timeoutMs: Dispatch.pick_opt(norm, :timeout, :timeoutMs) || DEFAULT_SPAWN_TIMEOUT_MS,
              background: true, stdin: true,
              onStdout: ->(data) { SpawnBridge.route_pipe_event(box, :out, data) },
              onStderr: ->(data) { SpawnBridge.route_pipe_event(box, :err, data) }
            }
            opts[:cwd] = norm[:cwd] if norm[:cwd]
            envs = Dispatch.pick_opt(norm, :env, :envs)
            opts[:envs] = envs if envs
            opts
          end

          def gate_call(&) = @snapshot_gate.after_snapshots(@id, &)
        end
      end
    end
  end
end
