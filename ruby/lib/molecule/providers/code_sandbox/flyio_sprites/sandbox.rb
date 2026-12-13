# frozen_string_literal: true

require_relative '../../../i18n'
require_relative 'errors'
require_relative 'sandbox_spawn'

module Molecule
  module Providers
    module CodeSandbox
      module FlyioSprites
        IMPORT_EXTRACT_TIMEOUT_MS = 55_000

        # Filesystem, archive import, and policy helpers mixin for FlyioSprites::Sandbox.
        module SandboxFiles
          def read_file(path) = Dispatch.invoke(root_fs, %i[read_file readFile], path, 'utf8')

          def write_file(path, content)
            Dispatch.invoke(root_fs, %i[write_file writeFile], path, content)
            nil
          end

          def read_dir(path)
            entries = Dispatch.invoke(root_fs, %i[readdir], path, { withFileTypes: true })
            Array(entries).map { |entry| project_dirent(entry) }
          end

          def delete_file(path)
            Dispatch.invoke(root_fs, %i[rm], path)
            nil
          end

          def import_files(path, archive)
            tmp = "/tmp/mol-import-#{(@clock.call * 1000).to_i.to_s(36)}.tar"
            Dispatch.invoke(root_fs, %i[write_file writeFile], tmp, collect_archive_bytes(archive))
            extract_imported_tar(path, tmp)
            nil
          end

          private

          def root_fs = Dispatch.invoke(@sprite, %i[filesystem], '/')

          def project_dirent(entry)
            has_dir_check = Dispatch.supports?(entry, :directory?, :isDirectory)
            is_dir = has_dir_check ? Dispatch.invoke(entry, %i[directory? isDirectory]) : false
            { name: Dispatch.read_attr(entry, :name).to_s, type: is_dir ? 'directory' : 'file' }
          end

          def collect_archive_bytes(archive)
            archive.map { |chunk| chunk.is_a?(String) ? chunk.b : chunk.pack('C*') }.join.b
          end

          def extract_imported_tar(path, tmp)
            result = run_import_extract(import_extract_command(path, tmp))
            return if result[:exitCode].zero?

            raise Error, Molecule::I18n.t(
              'codeSandbox.sprites.error.importExtract',
              { error: result[:stderr] },
              default: 'Extracting the imported archive failed: {{error}}'
            )
          end

          def import_extract_command(path, tmp)
            quoted_path = Dispatch.shell_quote(path)
            quoted_tmp = Dispatch.shell_quote(tmp)
            "mkdir -p #{quoted_path} && tar -xf #{quoted_tmp} -C #{quoted_path} " \
              "--no-same-owner --no-same-permissions && rm -f #{quoted_tmp}"
          end

          def run_import_extract(cmd)
            res = Dispatch.invoke(@sprite, %i[exec_file execFile], 'sh', ['-c', cmd],
                                  { timeout: IMPORT_EXTRACT_TIMEOUT_MS })
            Dispatch.to_exec_result(res)
          rescue StandardError => e
            recovered = Dispatch.extract_exec_result(e)
            return recovered if recovered

            raise
          end
        end

        # Live Fly Sprite facade implementing Molecule's Sandbox contract.
        class Sandbox
          include SandboxFiles
          include SandboxSpawn

          attr_reader :id, :status, :preview_url

          def initialize(sprite, status, on_unsupported_file_watch: nil, clock: nil)
            @sprite = sprite
            @id = Dispatch.read_attr(sprite, :name).to_s
            @status = status
            @preview_url = Dispatch.read_attr(sprite, :url).to_s
            @on_unsupported_file_watch = on_unsupported_file_watch
            @clock = clock || -> { Time.now.to_f }
          end

          def start = nil
          def stop = nil
          def sleep = nil
          def wake = nil

          def exec(command, opts = nil)
            exec_opts = build_exec_opts(Dispatch.normalize_hash(opts))
            result = Dispatch.invoke(@sprite, %i[exec_file execFile], 'sh', ['-c', command], exec_opts)
            Dispatch.to_exec_result(result)
          rescue StandardError => e
            recovered = Dispatch.extract_exec_result(e)
            return recovered if recovered

            raise
          end

          def get_preview_url(_port = nil) = @preview_url

          def on_file_change(_callback = nil, &)
            @on_unsupported_file_watch&.call
            -> {}
          end

          def update_resources(resources)
            norm = Dispatch.normalize_hash(resources)
            assert_memory_only!(norm)
            memory_mb = Dispatch.pick_opt(norm, :memoryMB, :memory_mb)
            return nil if memory_mb.nil?

            Dispatch.invoke(@sprite, %i[update_resources_policy updateResourcesPolicy],
                            { memory: { limitMB: memory_mb } })
            nil
          end

          alias set_resources update_resources

          def apply_network(rules)
            norm_rules = if rules.is_a?(Hash)
                           Dispatch.pick_opt(Dispatch.normalize_hash(rules), :rules, default: [])
                         else
                           Array(rules)
                         end
            Dispatch.invoke(@sprite, %i[update_network_policy updateNetworkPolicy], { rules: norm_rules })
            nil
          end

          private

          def build_exec_opts(norm)
            opts = {}
            opts[:cwd] = norm[:cwd] if norm[:cwd]
            opts[:env] = norm[:env] if norm[:env]
            timeout = Dispatch.pick_opt(norm, :timeout, :timeoutMs, :timeout_ms)
            opts[:timeout] = timeout if timeout
            opts
          end

          def assert_memory_only!(norm)
            has_cpu = !Dispatch.pick_opt(norm, :cpu).nil?
            has_disk = !Dispatch.pick_opt(norm, :diskMB, :disk_mb).nil?
            return unless has_cpu || has_disk

            raise Error, Molecule::I18n.t(
              'codeSandbox.sprites.error.resourcesUnsupported', nil,
              default: 'Sprites resource policy can only change the memory ceiling; cpu/disk are fixed.'
            )
          end
        end
      end
    end
  end
end
