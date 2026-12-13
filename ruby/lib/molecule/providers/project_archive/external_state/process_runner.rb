# frozen_string_literal: true

require 'json'

module Molecule
  module Providers
    module ProjectArchive
      module ExternalState
        # URI-component encoding and JS-compatible type-tag helpers for external-state providers.
        module ProcessFormatting
          UNESCAPED_URI = /[^A-Za-z0-9\-_.!~*'()]/n

          module_function

          def encode_uri_component(str)
            str.to_s.encode(Encoding::UTF_8).b.gsub(UNESCAPED_URI) { |b| format('%%%02X', b.ord) }
          end

          def js_type_tag(val)
            case val
            when nil then '[object Undefined]'
            when Array then '[object Array]'
            when String then '[object String]'
            when Numeric then '[object Number]'
            when Set then '[object Set]'
            when Hash then '[object Object]'
            else "[object #{val.class.name}]"
            end
          end
        end

        # Shared streaming process runner for external-state providers.
        module ProcessRunner
          MAX_STDERR = 8192

          module_function

          def encode_uri_component(str) = ProcessFormatting.encode_uri_component(str)
          def js_type_tag(val) = ProcessFormatting.js_type_tag(val)

          def dump_to_file(command, args, dest_path, env = {})
            out_r, out_w = IO.pipe
            err_r, err_w = IO.pipe
            pid = spawn_dump_child(command, args, out_w, err_w, env)
            written, stderr = drain_dump_pipes(out_r, err_r, dest_path)
            _, status = Process.waitpid2(pid)
            verify_dump_status!(command, status, written, stderr)
            written
          ensure
            [out_r, out_w, err_r, err_w].each { |io| io&.close unless io&.closed? }
          end

          def restore_from_file(command, args, src_path, env = {})
            in_r, in_w = IO.pipe
            err_r, err_w = IO.pipe
            pid = spawn_restore_child(command, args, in_r, err_w, env)
            stderr = pump_restore_pipes(src_path, in_w, err_r)
            _, status = Process.waitpid2(pid)
            verify_restore_status!(command, status, stderr)
            nil
          ensure
            [in_r, in_w, err_r, err_w].each { |io| io&.close unless io&.closed? }
          end

          def spawn_dump_child(command, args, out_w, err_w, env)
            pid = Process.spawn(env.transform_keys(&:to_s), [command, command], *args,
                                in: File::NULL, out: out_w, err: err_w)
            out_w.close
            err_w.close
            pid
          rescue Errno::ENOENT, Errno::EACCES => e
            raise "could not run #{command}: #{e.message}. It must be installed and on PATH " \
                  'for this provider to capture anything.'
          end

          def drain_dump_pipes(out_r, err_r, dest_path)
            out_r.binmode
            err_thread = Thread.new { read_capped(err_r) }
            written = File.open(dest_path, 'wb') { |f| IO.copy_stream(out_r, f) }
            [written, err_thread.value]
          end

          def verify_dump_status!(command, status, written, stderr)
            if status.signaled?
              sig = Signal.signame(status.termsig)
              raise "#{command} was killed by SIG#{sig} after #{written} bytes. " \
                    'The dump is TRUNCATED and must not be treated as complete.'
            end
            unless status.exitstatus.zero?
              raise "#{command} exited #{status.exitstatus}: #{stderr.strip.empty? ? 'no output' : stderr.strip}"
            end
            return unless written.zero?

            raise "#{command} produced 0 bytes — refusing to archive an empty dump."
          end

          def spawn_restore_child(command, args, in_r, err_w, env)
            pid = Process.spawn(env.transform_keys(&:to_s), [command, command], *args,
                                in: in_r, out: File::NULL, err: err_w)
            in_r.close
            err_w.close
            pid
          rescue Errno::ENOENT, Errno::EACCES => e
            raise "could not run #{command}: #{e.message}"
          end

          def pump_restore_pipes(src_path, in_w, err_r)
            in_w.binmode
            err_thread = Thread.new { read_capped(err_r) }
            feed_stdin(src_path, in_w)
            err_thread.value
          end

          def feed_stdin(src_path, in_w)
            File.open(src_path, 'rb') { |f| IO.copy_stream(f, in_w) }
          rescue Errno::EPIPE
            nil
          ensure
            in_w.close unless in_w.closed?
          end

          def verify_restore_status!(command, status, stderr)
            raise "#{command} was killed by SIG#{Signal.signame(status.termsig)} mid-restore." if status.signaled?
            return if status.exitstatus.zero?

            raise "#{command} exited #{status.exitstatus}: #{stderr.strip.empty? ? 'no output' : stderr.strip}"
          end

          def read_capped(io)
            buf = +''
            while buf.bytesize < MAX_STDERR && (chunk = io.read(4096))
              buf << chunk.encode(Encoding::UTF_8, invalid: :replace, undef: :replace)
            end
            io.read while io.read(4096)
            buf[0, MAX_STDERR]
          end
        end
      end
    end
  end
end
