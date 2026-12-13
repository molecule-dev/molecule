# frozen_string_literal: true

require 'base64'
require_relative 'archive'
require_relative 'mux_parser'
require_relative 'support'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Passive read-only handle backed solely by Docker's inspect + archive endpoints.
        class ReadOnlyHandle
          def initialize(provider, container_id)
            @provider = provider
            @container_id = container_id
          end

          def export_files(path)
            desc = @provider.describe(@container_id)
            raise 'Passive sandbox files unavailable' unless desc && desc[:status] == 'running'

            Archive.export_container_files(@provider.archive_context, @container_id, path)
          end
        end

        # Exec orchestration helpers for Docker sandboxes (timeout wrap, demux, inspect poll, 409 retry).
        module SandboxExec
          START_TIMEOUT_MS = 120_000

          module_function

          def run_exec(provider, container_id, command, opts)
            exec_once(provider, container_id, command, opts)
          rescue StandardError => e
            raise unless /is not running|\b409\b/.match?(e.message.to_s)

            restart_for_exec(provider, container_id)
            exec_once(provider, container_id, command, opts)
          end

          def exec_once(provider, container_id, command, opts)
            timeout_ms = Support.fetch_key(opts, :timeout)
            created = provider.docker_api("/containers/#{container_id}/exec", 'POST',
                                          exec_body(command, opts, timeout_ms))
            exec_id = Support.fetch_key(created, :Id)
            raw = provider.docker_api_raw("/exec/#{exec_id}/start", 'POST', { Detach: false, Tty: false })
            stdout, stderr = MuxParser.demux(raw)
            code = await_exec_exit_code(provider, exec_id, timeout_ms)
            { stdout:, stderr:, exitCode: code.nil? ? -1 : code }
          end

          def exec_body(command, opts, timeout_ms)
            wrapped = wrap_timeout(command, timeout_ms)
            body = { Cmd: ['sh', '-c', wrapped], AttachStdout: true, AttachStderr: true,
                     WorkingDir: Support.fetch_key(opts, :cwd) || '/workspace' }
            env = Support.fetch_key(opts, :env)
            body[:Env] = env.map { |k, v| "#{k}=#{v}" } if env.is_a?(Hash)
            body
          end

          def wrap_timeout(command, timeout_ms)
            return command unless timeout_ms

            "timeout #{(timeout_ms / 1000.0).ceil} sh -c #{Support.shell_quote(command)}"
          end

          def spawn_exec_body(command, opts, tty)
            body = { Cmd: ['sh', '-c', command], AttachStdin: true, AttachStdout: true, AttachStderr: true,
                     Tty: tty, WorkingDir: Support.fetch_key(opts, :cwd) || '/workspace' }
            pty = Support.fetch_key(opts, :pty)
            body[:ConsoleSize] = [Support.fetch_key(pty, :rows), Support.fetch_key(pty, :cols)] if tty
            env = Support.fetch_key(opts, :env)
            body[:Env] = env.map { |k, v| "#{k}=#{v}" } if env.is_a?(Hash)
            body
          end

          def await_exec_exit_code(provider, exec_id, timeout_ms)
            res = provider.docker_api("/exec/#{exec_id}/json")
            res = poll_exec(provider, exec_id, res, timeout_ms) if Support.fetch_key(res, :Running)
            Support.fetch_key(res, :ExitCode)
          end

          def poll_exec(provider, exec_id, res, timeout_ms)
            deadline = provider.clock.call + (timeout_ms ? timeout_ms + 30_000 : 600_000)
            while Support.fetch_key(res, :Running) && provider.clock.call < deadline
              provider.sleeper.call(2_000)
              res = provider.docker_api("/exec/#{exec_id}/json")
            end
            res
          end

          def restart_for_exec(provider, container_id)
            provider.docker_api("/containers/#{container_id}/start", 'POST', nil, timeout_ms: START_TIMEOUT_MS)
          rescue StandardError
            nil
          end
        end

        # Exec-based file operations and post-import ownership repair for Docker sandboxes.
        module SandboxFiles
          WRITE_CHUNK = 60_000

          module_function

          def read_file(sandbox, path)
            result = sandbox.exec("cat #{Support.shell_quote(path)}")
            return result[:stdout] if result[:exitCode].zero?

            raise Molecule::I18n.t('codeSandbox.docker.error.readFailed',
                                   { path:, error: result[:stderr] },
                                   default: 'Failed to read {{path}}: {{error}}')
          end

          def write_file(sandbox, path, content)
            b64 = Base64.strict_encode64(content.to_s)
            quoted_path = Support.shell_quote(path)
            chunk = Support.shell_quote(b64[0, WRITE_CHUNK].to_s)
            first = "mkdir -p \"$(dirname #{quoted_path})\" && echo #{chunk} | base64 -d > #{quoted_path}"
            assert_write_ok!(sandbox.exec(first), path)
            write_remaining_chunks(sandbox, path, quoted_path, b64)
            nil
          end

          def write_remaining_chunks(sandbox, path, quoted_path, b64)
            idx = WRITE_CHUNK
            while idx < b64.length
              chunk = Support.shell_quote(b64[idx, WRITE_CHUNK])
              assert_write_ok!(sandbox.exec("echo #{chunk} | base64 -d >> #{quoted_path}"), path)
              idx += WRITE_CHUNK
            end
          end

          def assert_write_ok!(result, path)
            return if result[:exitCode].zero?

            raise Molecule::I18n.t('codeSandbox.docker.error.writeFailed',
                                   { path:, error: result[:stderr] },
                                   default: 'Failed to write {{path}}: {{error}}')
          end

          def read_dir(sandbox, path)
            dir_path = path.end_with?('/') ? path : "#{path}/"
            result = sandbox.exec("ls -la --time-style=+%s #{Support.shell_quote(dir_path)}")
            unless result[:exitCode].zero?
              raise Molecule::I18n.t('codeSandbox.docker.error.readDirFailed',
                                     { path:, error: result[:stderr] },
                                     default: 'Failed to list {{path}}: {{error}}')
            end
            parse_ls_output(result[:stdout])
          end

          def parse_ls_output(stdout)
            stdout.to_s.strip.split("\n").reject(&:empty?).filter_map do |line|
              next if /\Atotal\s/.match?(line)

              parse_ls_line(line)
            end
          end

          def parse_ls_line(line)
            parts = line.split(/\s+/)
            raw_name = parts[6..]&.join(' ').to_s
            return nil if %w[. ..].include?(raw_name)

            build_dir_entry(line, parts[4].to_i, raw_name)
          end

          def build_dir_entry(line, size, raw_name)
            is_dir = line.start_with?('d')
            name, target = split_symlink(line.start_with?('l'), raw_name)
            entry = { name:, type: is_dir ? 'directory' : 'file', size: is_dir ? nil : size }
            entry[:symlinkTarget] = target if target && !target.empty?
            entry
          end

          def split_symlink(is_symlink, raw_name)
            arrow = is_symlink ? raw_name.index(' -> ') : nil
            arrow ? [raw_name[0...arrow], raw_name[(arrow + 4)..]] : [raw_name, nil]
          end

          def delete_file(sandbox, path)
            result = sandbox.exec("rm -rf #{Support.shell_quote(path)}")
            return nil if result[:exitCode].zero?

            raise Molecule::I18n.t('codeSandbox.docker.error.deleteFailed',
                                   { path:, error: result[:stderr] },
                                   default: 'Failed to delete {{path}}: {{error}}')
          end

          def chown_imported_tree(provider, container_id, path)
            cmd = "chown -R --reference=/workspace #{Support.shell_quote(path)} || true"
            body = { Cmd: ['sh', '-c', cmd], User: 'root', AttachStdout: false, AttachStderr: false }
            created = provider.docker_api("/containers/#{container_id}/exec", 'POST', body)
            exec_id = Support.fetch_key(created, :Id)
            provider.docker_api("/exec/#{exec_id}/start", 'POST', { Detach: false, Tty: false }) if exec_id
          rescue StandardError
            nil
          end
        end
      end
    end
  end
end
