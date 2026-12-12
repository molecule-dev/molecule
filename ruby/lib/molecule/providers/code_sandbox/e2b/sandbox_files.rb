# frozen_string_literal: true

require 'securerandom'
require_relative 'errors'
require_relative 'sandbox_archive'

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        # Streaming 8 MB archive spooler helper for E2B::Sandbox#import_files.
        class ArchiveSpooler
          IMPORT_PIECE_BYTES = 8 * 1024 * 1024

          def initialize(sandbox, tar_path, piece_path)
            @sandbox = sandbox
            @tar_path = tar_path
            @piece_path = piece_path
            @pending = []
            @bytes = 0
            @pieces = 0
          end

          def spool(archive)
            archive.each { |chunk| ingest_chunk(chunk) }
            flush
            @pieces
          end

          private

          def ingest_chunk(chunk)
            raw = chunk.is_a?(String) ? chunk.b : chunk.pack('C*')
            offset = 0
            while offset < raw.bytesize
              offset += take_slice(raw, offset)
              flush if @bytes >= IMPORT_PIECE_BYTES
            end
          end

          def take_slice(raw, offset)
            slice = String.new(raw.byteslice(offset, IMPORT_PIECE_BYTES - @bytes), encoding: Encoding::BINARY)
            @pending << slice
            @bytes += slice.bytesize
            slice.bytesize
          end

          def flush
            return if @bytes.zero?

            piece = @pending.join.b
            @pending = []
            @bytes = 0
            @sandbox.send(:write_spool_piece, @piece_path, @tar_path, piece, @pieces)
            @pieces += 1
          end
        end

        # File and bulk tar import/export operations mixin for E2B::Sandbox.
        module SandboxFiles
          EXPORT_READ_TIMEOUT_MS = 300_000
          IMPORT_PIECE_BYTES = ArchiveSpooler::IMPORT_PIECE_BYTES

          def read_file(path) = call { |sbx| Dispatch.invoke(Dispatch.read_attr(sbx, :files), %i[read], path) }

          def write_file(path, content)
            call { |sbx| Dispatch.invoke(Dispatch.read_attr(sbx, :files), %i[write], path, content) }
            nil
          end

          def read_file_bytes(path)
            call { |sbx| Dispatch.invoke(Dispatch.read_attr(sbx, :files), %i[read], path, { format: 'bytes' }) }
          end

          def write_file_bytes(path, data)
            call { |sbx| Dispatch.invoke(Dispatch.read_attr(sbx, :files), %i[write], path, data) }
            nil
          end

          def read_dir(path)
            dir_path = path.end_with?('/') ? path : "#{path}/"
            result = exec("ls -la --time-style=+%s '#{dir_path.gsub("'", "'\\\\''")}'")
            if result[:exitCode] != 0
              detail = result[:stderr].empty? ? "exit #{result[:exitCode]}" : result[:stderr]
              raise Error, "Failed to list #{path}: #{detail}"
            end
            parse_ls_output(result[:stdout])
          end

          def delete_file(path)
            call { |sbx| Dispatch.invoke(Dispatch.read_attr(sbx, :files), %i[remove], path) }
            nil
          end

          def on_file_change(_callback = nil, &) = -> {}

          def import_files(path, archive)
            tar_path = "/tmp/mol-import-#{unique_tag}.tar"
            piece_path = "#{tar_path}.piece"
            pieces = ArchiveSpooler.new(self, tar_path, piece_path).spool(archive)
            create_empty_tar(tar_path) if pieces.zero?
            extract_tar(tar_path, path)
            nil
          ensure
            cleanup_temp_files("#{tar_path} #{piece_path}", 30_000) if tar_path
          end

          def export_files(path)
            _trimmed, parent, name = ArchiveHelpers.parse_export_path(path, 'exportFiles')
            tar_path = "/tmp/mol-export-#{unique_tag}.tar"
            bytes = build_and_read_export(tar_path, parent, name)
            Enumerator.new { |y| y << bytes }
          ensure
            cleanup_temp_files(tar_path, 20_000) if tar_path
          end

          private

          def unique_tag = "#{now_ms.to_s(36)}-#{SecureRandom.hex(4)}"

          def parse_ls_output(stdout)
            stdout.strip.split("\n").reject { |l| l.empty? || l.start_with?('total ') }
                  .filter_map { |line| ArchiveHelpers.parse_ls_line(line) }
          end

          def write_spool_piece(piece_path, tar_path, piece, pieces)
            call { |sbx| Dispatch.invoke(Dispatch.read_attr(sbx, :files), %i[write], piece_path, piece) }
            redir = pieces.zero? ? '>' : '>>'
            r = run_command("cat #{piece_path} #{redir} #{tar_path} && rm -f #{piece_path}", 120_000)
            return if r[:exitCode].zero?

            raise Error, "importFiles: spooling the archive failed (#{r[:exitCode]}): #{r[:stderr][0, 300]}"
          end

          def create_empty_tar(tar_path)
            created = run_command(": > #{tar_path}", 30_000)
            return if created[:exitCode].zero?

            raise Error,
                  "importFiles: creating the empty archive failed (#{created[:exitCode]}): #{created[:stderr][0, 300]}"
          end

          def extract_tar(tar_path, path)
            q = Dispatch.shell_quote(path)
            r = run_command("mkdir -p #{q} && tar xf #{tar_path} -C #{q} --no-same-owner --no-same-permissions",
                            300_000)
            return if r[:exitCode].zero?

            raise Error, "importFiles: tar extract failed (#{r[:exitCode]}): #{r[:stderr][0, 300]}"
          end

          def build_and_read_export(tar_path, parent, name)
            r = run_command(
              "tar cf #{tar_path} -C #{Dispatch.shell_quote(parent)} #{Dispatch.shell_quote(name)}", 300_000
            )
            unless r[:exitCode].zero?
              raise Error, "exportFiles: tar create failed (#{r[:exitCode]}): #{r[:stderr][0, 300]}"
            end

            call do |sbx|
              Dispatch.invoke(Dispatch.read_attr(sbx, :files), %i[read], tar_path,
                              { format: 'bytes', requestTimeoutMs: EXPORT_READ_TIMEOUT_MS })
            end
          end

          def cleanup_temp_files(targets, timeout_ms)
            call do |sbx|
              Dispatch.invoke(Dispatch.read_attr(sbx, :commands), %i[run], "rm -f #{targets}",
                              { timeoutMs: timeout_ms })
            end
          rescue StandardError
            nil
          end
        end
      end
    end
  end
end
