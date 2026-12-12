# frozen_string_literal: true

require_relative 'errors'

module Molecule
  module Providers
    module CodeSandbox
      module FlyioSprites
        # Streaming process handle returned by FlyioSprites::Sandbox#spawn.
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

        # Streaming spawn mixin for FlyioSprites::Sandbox (rejects PTY when unavailable).
        module SandboxSpawn
          def spawn(command, opts = nil)
            norm = Dispatch.normalize_hash(opts)
            pty = norm[:pty]
            return spawn_via_sprite(command, norm, pty) if Dispatch.supports?(@sprite, :spawn)
            raise Error, 'Fly Sprites client does not support PTY spawn' if pty

            spawn_via_exec(command, norm)
          end

          private

          def spawn_via_sprite(command, norm, pty)
            opts = build_exec_opts(norm)
            if pty
              size = Dispatch.normalize_hash(pty)
              opts.merge!(tty: true, cols: size[:cols], rows: size[:rows])
            end
            proc_handle = Dispatch.invoke(@sprite, %i[spawn], 'sh', ['-c', command], opts)
            wrap_sprite_spawn_handle(proc_handle, pty)
          end

          def wrap_sprite_spawn_handle(proc_handle, pty)
            resize_fn = build_resize_fn(proc_handle, pty)
            handle = SpawnHandle.new(
              write_fn: ->(data) { Dispatch.invoke(proc_handle, %i[write send_stdin sendStdin], data) },
              kill_fn: -> { Dispatch.invoke(proc_handle, %i[kill]) },
              resize_fn:
            )
            wire_stream_callbacks(proc_handle, handle)
            wire_close_callback(proc_handle, handle)
            handle
          end

          def build_resize_fn(proc_handle, pty)
            return nil unless pty && Dispatch.supports?(proc_handle, :resize)

            ->(size) { Dispatch.invoke(proc_handle, %i[resize], size) }
          end

          def wire_stream_callbacks(proc_handle, handle)
            if Dispatch.supports?(proc_handle, :on_stdout, :onStdout)
              Dispatch.invoke(proc_handle, %i[on_stdout onStdout], ->(data) { handle.emit_stdout(data) })
            end
            return unless Dispatch.supports?(proc_handle, :on_stderr, :onStderr)

            Dispatch.invoke(proc_handle, %i[on_stderr onStderr], ->(data) { handle.emit_stderr(data) })
          end

          def wire_close_callback(proc_handle, handle)
            if Dispatch.supports?(proc_handle, :on_close, :onClose)
              Dispatch.invoke(proc_handle, %i[on_close onClose], -> { handle.fire_close })
            elsif Dispatch.supports?(proc_handle, :wait)
              Thread.new { wait_and_close(proc_handle, handle) }
            end
          end

          def wait_and_close(proc_handle, handle)
            Dispatch.invoke(proc_handle, %i[wait])
          rescue StandardError
            nil
          ensure
            handle.fire_close
          end

          def spawn_via_exec(command, norm)
            worker = nil
            handle = SpawnHandle.new(write_fn: ->(_data) {}, kill_fn: -> { worker&.kill })
            worker = Thread.new { run_exec_spawn(command, norm, handle) }
            handle
          end

          def run_exec_spawn(command, norm, handle)
            res = exec(command, norm)
            handle.emit_stdout(res[:stdout]) unless res[:stdout].empty?
            handle.emit_stderr(res[:stderr]) unless res[:stderr].empty?
          rescue StandardError
            nil
          ensure
            handle.fire_close
          end
        end
      end
    end
  end
end
