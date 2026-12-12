# frozen_string_literal: true

require_relative 'mux_parser'
require_relative 'support'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Socket I/O loop, remote kill exec, and inspect-based exit watcher for SpawnHandle.
        module SpawnLifecycle
          private

          def setup_handle
            configure_socket_timeout
            install_resize_method if @tty
            attach_socket_reader
          end

          def configure_socket_timeout
            if @socket.respond_to?(:set_timeout)
              @socket.set_timeout(SpawnHandle::IDLE_TIMEOUT_MS)
            elsif @socket.respond_to?(:timeout=)
              @socket.timeout = SpawnHandle::IDLE_TIMEOUT_MS / 1000.0
            end
          end

          def install_resize_method
            define_singleton_method(:resize) do |size|
              rows = [1, Support.fetch_key(size, :rows).to_i].max
              cols = [1, Support.fetch_key(size, :cols).to_i].max
              @provider.docker_api("/exec/#{@exec_id}/resize?h=#{rows}&w=#{cols}", 'POST')
            rescue StandardError => e
              Support.log_event(@provider.logger, :debug, 'Spawn resize failed', { error: e.message })
            end
          end

          def attach_socket_reader
            return attach_event_socket if @socket.respond_to?(:on)
            return unless @socket.respond_to?(:readpartial)

            @reader_thread = Thread.new { read_socket_loop }
          end

          def attach_event_socket
            @socket.on(:data) { |chunk| feed_chunk(chunk) }
            @socket.on(:timeout) { destroy_socket }
            @socket.on(:close) { handle_socket_end }
            @socket.on(:error) { |err| handle_socket_error(err) }
          end

          def read_socket_loop
            feed_chunk(@socket.readpartial(16_384)) until socket_closed?
          rescue IO::TimeoutError
            destroy_socket
          rescue IOError
            nil
          rescue StandardError => e
            Support.log_event(@provider.logger, :debug, 'Spawn socket error', { error: e.message })
          ensure
            handle_socket_end
          end

          def feed_mux(chunk)
            @parser.feed(chunk)
          rescue StandardError => e
            Support.log_event(@provider.logger, :debug, 'Spawn parser error, destroying socket', { error: e.message })
            destroy_socket
          end

          def handle_socket_error(err)
            msg = err.respond_to?(:message) ? err.message : err.to_s
            Support.log_event(@provider.logger, :debug, 'Spawn socket error', { error: msg })
            handle_socket_end
          end

          def handle_socket_end
            @parser.clear
            watch_exit
          end
        end

        # Remote kill exec and inspect-based exit watcher for SpawnHandle.
        module SpawnExit
          private

          def kill_remote_process
            inspected = inspect_exec
            return if Support.fetch_key(inspected, :Running) == false

            pid = Support.fetch_key(inspected, :Pid)
            raise 'Docker exec inspect returned no running process id' unless pid.is_a?(Integer) && pid.positive?

            run_kill_exec(pid)
          rescue StandardError => e
            Support.log_event(@provider.logger, :debug, 'Spawn remote kill failed', { error: e.message })
          end

          def run_kill_exec(pid)
            body = { Cmd: ['sh', '-c', "kill -KILL #{pid}"],
                     AttachStdin: false, AttachStdout: false, AttachStderr: false, Tty: false }
            killer = @provider.docker_api("/containers/#{@container_id}/exec", 'POST', body)
            killer_id = Support.fetch_key(killer, :Id)
            raise 'Docker did not create the exec kill command' unless killer_id && !killer_id.empty?

            @provider.docker_api("/exec/#{killer_id}/start", 'POST', { Detach: false, Tty: false })
          end

          def watch_exit
            return if @state[:exit_watching] || @state[:closed]

            @state[:exit_watching] = true
            return fire_close if exec_exited?

            @exit_thread = Thread.new { poll_exit_status }
          end

          def poll_exit_status
            until @state[:closed]
              @provider.sleeper.call(25)
              return fire_close if exec_exited?
            end
          end

          def exec_exited?
            Support.fetch_key(inspect_exec, :Running) == false
          rescue StandardError => e
            Support.log_event(@provider.logger, :debug, 'Spawn exit inspect failed', { error: e.message })
            false
          end

          def inspect_exec = @provider.docker_api("/exec/#{@exec_id}/json")

          def fire_close
            return if @state[:closed]

            @state[:closed] = true
            @close_cb&.call
          end

          def socket_closed?
            return @socket.destroyed? if @socket.respond_to?(:destroyed?)

            @socket.respond_to?(:closed?) && @socket.closed?
          end

          def destroy_socket
            return if socket_closed?

            @socket.respond_to?(:destroy) ? @socket.destroy : @socket.close
          rescue IOError
            nil
          end
        end

        # Handle to a spawned Docker exec process with streaming I/O, kill, and optional PTY resize.
        class SpawnHandle
          include SpawnLifecycle
          include SpawnExit

          IDLE_TIMEOUT_MS = 600_000

          def initialize(provider:, container_id:, exec_id:, socket:, tty:)
            @provider = provider
            @container_id = container_id
            @exec_id = exec_id
            @socket = socket
            @tty = tty
            @parser = MuxParser.new
            @tty_listeners = []
            @pending_tty = []
            @state = { closed: false, kill_requested: false, exit_watching: false }
            setup_handle
          end

          def write(data)
            @socket.write(data) unless socket_closed?
          end

          def on_stdout(callback = nil, &block)
            handler = callback || block
            return @parser.on_stdout(handler) unless @tty

            @tty_listeners << handler
            handler.call(@pending_tty.shift) until @pending_tty.empty?
          end

          def on_stderr(callback = nil, &block)
            @parser.on_stderr(callback || block) unless @tty
          end

          def on_close(callback = nil, &block)
            @close_cb = callback || block
            @close_cb&.call if @state[:closed]
          end

          def kill
            return if @state[:kill_requested]

            @state[:kill_requested] = true
            kill_remote_process
          ensure
            destroy_socket
            watch_exit
          end

          def feed_chunk(chunk)
            return feed_mux(chunk) unless @tty

            text = chunk.to_s.dup.force_encoding(Encoding::UTF_8)
            return @pending_tty << text if @tty_listeners.empty?

            @tty_listeners.each { |cb| cb.call(text) }
          end
        end
      end
    end
  end
end
