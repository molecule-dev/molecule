# frozen_string_literal: true

require 'base64'
require_relative 'exec'
require_relative 'ids'
require_relative 'import_relay'
require_relative 'import_transfer'
require_relative 'types'
require_relative 'utilities'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # File read/write/dir/delete helpers executed via Fly exec inside Sandbox.
        module SandboxFiles
          WRITE_CHUNK_BASE64 = 12_000
          FILE_OP_TIMEOUT_MS = 30_000

          def read_file(path)
            result = exec("cat #{Utilities.shell_quote(path)}", { timeout: FILE_OP_TIMEOUT_MS })
            unless result[:exitCode].zero?
              raise Support.translate('codeSandbox.flyio.error.readFailed', { path:, error: result[:stderr] },
                                      default: 'Failed to read {{path}}: {{error}}')
            end

            result[:stdout]
          end

          def write_file(path, content)
            write_base64_chunks(path, Base64.strict_encode64(content.to_s.encode('UTF-8')))
          end

          def read_file_bytes(path)
            result = exec("base64 -w0 #{Utilities.shell_quote(path)}", { timeout: FILE_OP_TIMEOUT_MS })
            unless result[:exitCode].zero?
              raise Support.translate('codeSandbox.flyio.error.readFailed', { path:, error: result[:stderr] },
                                      default: 'Failed to read {{path}}: {{error}}')
            end

            Base64.decode64(result[:stdout].strip).b
          end

          def write_file_bytes(path, data)
            bytes = data.is_a?(Array) ? data.pack('C*') : data.to_s.b
            write_base64_chunks(path, Base64.strict_encode64(bytes))
          end

          def read_dir(path)
            dir_path = path.end_with?('/') ? path : "#{path}/"
            result = exec("ls -la --time-style=+%s #{Utilities.shell_quote(dir_path)}", { timeout: FILE_OP_TIMEOUT_MS })
            unless result[:exitCode].zero?
              raise Support.translate('codeSandbox.flyio.error.readDirFailed', { path:, error: result[:stderr] },
                                      default: 'Failed to list {{path}}: {{error}}')
            end

            parse_ls_output(result[:stdout])
          end

          def delete_file(path)
            result = exec("rm -rf #{Utilities.shell_quote(path)}", { timeout: FILE_OP_TIMEOUT_MS })
            return nil if result[:exitCode].zero?

            raise Support.translate('codeSandbox.flyio.error.deleteFailed', { path:, error: result[:stderr] },
                                    default: 'Failed to delete {{path}}: {{error}}')
          end

          private

          def write_base64_chunks(path, base64)
            quoted = Utilities.shell_quote(path)
            first = base64[0, WRITE_CHUNK_BASE64].to_s
            cmd = "mkdir -p \"$(dirname #{quoted})\" && " \
                  "printf %s #{Utilities.shell_quote(first)} | base64 -d > #{quoted}"
            check_write!(path, exec(cmd, { timeout: FILE_OP_TIMEOUT_MS }))
            write_remaining_chunks(path, quoted, base64)
          end

          def write_remaining_chunks(path, quoted, base64)
            offset = WRITE_CHUNK_BASE64
            while offset < base64.length
              chunk = base64[offset, WRITE_CHUNK_BASE64].to_s
              check_write!(path, exec("printf %s #{Utilities.shell_quote(chunk)} | base64 -d >> #{quoted}",
                                      { timeout: FILE_OP_TIMEOUT_MS }))
              offset += WRITE_CHUNK_BASE64
            end
          end

          def check_write!(path, result)
            return if result[:exitCode].zero?

            raise Support.translate('codeSandbox.flyio.error.writeFailed', { path:, error: result[:stderr] },
                                    default: 'Failed to write {{path}}: {{error}}')
          end

          def parse_ls_output(stdout)
            stdout.strip.split("\n").reject { |line| line.empty? || /\Atotal\s/.match?(line) }
                  .filter_map { |line| parse_ls_line(line) }
          end

          def parse_ls_line(line)
            parts = line.split(/\s+/)
            raw_name = parts[6..]&.join(' ').to_s
            return nil if ['.', '..'].include?(raw_name)

            build_dir_entry(line, parts, raw_name)
          end

          def build_dir_entry(line, parts, raw_name)
            is_dir = line.start_with?('d')
            name, target = split_symlink(raw_name, line.start_with?('l'))
            entry = { name:, type: is_dir ? 'directory' : 'file', size: is_dir ? nil : parts[4].to_i }
            entry[:symlinkTarget] = target if target
            entry
          end

          def split_symlink(raw_name, is_symlink)
            return [raw_name, nil] unless is_symlink && raw_name.include?(' -> ')

            idx = raw_name.index(' -> ')
            [raw_name[0...idx], raw_name[(idx + 4)..]]
          end
        end

        # Live sandbox facade bound to one Fly Machine (<app>:<machineId>).
        # Deliberately omits `spawn`, `export_files`, and `export_archive`.
        class Sandbox
          include SandboxFiles
          include ImportTransfer
          include ImportRelay

          attr_reader :id, :status, :preview_url, :app, :machine_id

          def initialize(provider, app, machine_id, initial_status)
            @provider = provider
            @app = app
            @machine_id = machine_id
            @id = Ids.to_sandbox_id(app, machine_id)
            @status = initial_status
            @preview_url = provider.send(:render_preview_url, app, machine_id)
            @raw_exec = provider.send(:raw_exec, app, machine_id)
          end

          def start
            @provider.send(:start_machine, @app, @machine_id)
            @status = 'running'
            nil
          end

          def stop
            @provider.send(:client).request("/apps/#{@app}/machines/#{@machine_id}/stop", method: 'POST')
            @status = 'stopped'
            nil
          end

          def sleep
            @provider.send(:client).request("/apps/#{@app}/machines/#{@machine_id}/suspend", method: 'POST')
            @status = 'sleeping'
            nil
          end

          def wake
            @provider.send(:start_machine, @app, @machine_id)
            @status = 'running'
            nil
          end

          def hibernate
            sleep
            { processesPreserved: true, mechanism: 'suspend' }
          end

          def resume
            wake
            { processesPreserved: true, mechanism: 'suspend' }
          end

          def update_resources(resources)
            @status = @provider.send(:apply_resources, @app, @machine_id, resources)
            nil
          end
          alias set_resources update_resources

          def update_idle_action(action)
            @status = @provider.send(:apply_idle_action, @app, @machine_id, action)
            nil
          end
          alias set_idle_action update_idle_action

          def exec(command, opts = nil)
            Exec.exec_command(@raw_exec, command, opts, ProviderConfig::WORKSPACE_PATH,
                              sleeper: @provider.send(:client).sleeper,
                              now: @provider.send(:now_clock), logger: @provider.send(:logger_obj))
          end

          def get_preview_url(port = nil)
            @provider.send(:render_preview_url, @app, @machine_id, port)
          end

          def on_file_change(_callback = nil, &)
            @provider.send(:warn_no_file_watch_once)
            -> {}
          end
        end
      end
    end
  end
end
