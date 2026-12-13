# frozen_string_literal: true

require 'base64'
require 'securerandom'
require 'stringio'
require 'zlib'
require_relative 'http_transport'
require_relative 'import_transfer'
require_relative 'types'
require_relative 'utilities'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Chunked base64 fallback helpers for import_files when object storage is unavailable.
        module ImportChunkedFallback
          IMPORT_WRITE_CHUNK_BASE64 = 12_000
          FILE_OP_TIMEOUT_MS = 30_000

          private

          def import_via_chunked_exec(path, gzip_data)
            tmp = "#{ProviderConfig::WORKSPACE_PATH}/.mol-import-#{@machine_id}-#{unique_import_suffix}.tgz"
            write_chunked_archive!(path, tmp, Base64.strict_encode64(gzip_data))
            extract_chunked_archive!(path, tmp)
          end

          def extract_chunked_archive!(path, tmp)
            quoted_path = Utilities.shell_quote(path)
            quoted_tmp = Utilities.shell_quote(tmp)
            cmd = "mkdir -p #{quoted_path} && tar -xzf #{quoted_tmp} -C #{quoted_path} " \
                  "--no-same-owner --no-same-permissions; rc=$?; rm -f #{quoted_tmp}; exit $rc"
            check_import_exec!(exec(cmd, { timeout: ImportTransfer::IMPORT_EXTRACT_TIMEOUT_MS }), path, 'extract')
          end

          def write_chunked_archive!(path, tmp, base64)
            quoted_tmp = Utilities.shell_quote(tmp)
            offset = 0
            loop do
              write_archive_chunk!(path, quoted_tmp, base64[offset, IMPORT_WRITE_CHUNK_BASE64].to_s, offset.zero?)
              offset += IMPORT_WRITE_CHUNK_BASE64
              break if offset >= base64.length
            end
          rescue StandardError
            discard_workspace_archive(tmp)
            raise
          end

          def write_archive_chunk!(path, quoted_tmp, chunk, first)
            op = first ? '>' : '>>'
            cmd = "printf %s #{Utilities.shell_quote(chunk)} | base64 -d #{op} #{quoted_tmp}"
            check_import_exec!(exec(cmd, { timeout: FILE_OP_TIMEOUT_MS }), path, 'write')
          end

          def discard_workspace_archive(tmp)
            exec("rm -f #{Utilities.shell_quote(tmp)}", { timeout: FILE_OP_TIMEOUT_MS })
          rescue StandardError => e
            Support.log(@provider.send(:logger_obj), :warn,
                        'Could not remove the temp import archive after a failed import — ' \
                        'it stays on the workspace volume', { tmp:, error: e })
          end

          def check_import_exec!(result, path, step)
            return if result[:exitCode].zero?

            err = result[:stderr].empty? ? result[:stdout] : result[:stderr]
            raise Support.translate('codeSandbox.flyio.error.importFailed', { path:, step:, error: err },
                                    default: 'Failed to import files into {{path}} ({{step}}): {{error}}')
          end

          def unique_import_suffix
            "#{Support.now_ms(@provider.send(:now_clock)).to_s(36)}#{SecureRandom.hex(4)}"
          end
        end

        # Relayed tar import (import_files): presigned object-store pull with chunked base64 fallback.
        module ImportRelay
          include ImportChunkedFallback

          IMPORT_PRESIGN_EXPIRY_SECONDS = 3600

          def import_files(path, archive)
            gzip_data = gzip_bytes(collect_archive_bytes(archive))
            store = @provider.send(:template_context)[:store]
            return if store && try_import_via_store?(path, gzip_data, store)

            import_via_chunked_exec(path, gzip_data)
          end

          private

          def collect_archive_bytes(archive)
            return archive.b if archive.is_a?(String)
            return archive.read.to_s.b if archive.respond_to?(:read)

            buf = +''.b
            archive.each { |chunk| buf << chunk.to_s.b }
            buf
          end

          def gzip_bytes(data)
            io = StringIO.new(+'', 'wb')
            Zlib::GzipWriter.wrap(io) { |writer| writer.write(data) }
            io.string
          end

          def try_import_via_store?(path, gzip_data, store)
            key = "#{store.prefix}/.imports/#{@machine_id}-#{unique_import_suffix}.tar.gz"
            state = { uploaded: false }
            execute_store_import!(path, gzip_data, store, key, state)
            true
          rescue StandardError => e
            log_store_import_failure(store, key, state[:uploaded], e)
            false
          end

          def execute_store_import!(path, gzip_data, store, key, state)
            upload_to_presigned_put!(store, key, gzip_data, state)
            result = exec_presigned_extract(path, store.presign_get(key, IMPORT_PRESIGN_EXPIRY_SECONDS))
            state[:uploaded] = false
            remove_store_object_quietly(store, key,
                                        'importFiles temp object cleanup failed — it stays in the object store')
            check_import_exec!(result, path, 'download')
          end

          def log_store_import_failure(store, key, uploaded, error)
            if uploaded
              msg = 'Could not remove the uploaded import archive after a failed import — it stays in the object store'
              remove_store_object_quietly(store, key, msg)
            end
            Support.log(@provider.send(:logger_obj), :warn,
                        'importFiles via object store failed; falling back to chunked exec', { error: })
          end

          def upload_to_presigned_put!(store, key, gzip_data, state)
            put_url = store.presign_put(key, IMPORT_PRESIGN_EXPIRY_SECONDS)
            state[:uploaded] = true
            res = HttpTransport.invoke(@provider.send(:external_fetch), put_url, method: 'PUT', body: gzip_data)
            raise "presigned PUT to the object store failed: #{res[:status]}" unless res[:ok]
          end

          def exec_presigned_extract(path, get_url)
            quoted = Utilities.shell_quote(path)
            curl = 'curl --fail-with-body -sS --retry 3 --retry-connrefused -o "$archive" ' \
                   "#{Utilities.shell_quote(get_url)} || { rc=$?; rm -f \"$archive\"; exit $rc; }"
            tar = "tar -C #{quoted} --no-same-owner --no-same-permissions -xzf \"$archive\" " \
                  '|| { rc=$?; rm -f "$archive"; exit $rc; }'
            script = ['set -e', "mkdir -p #{quoted}", 'archive=$(mktemp /tmp/mol-import-XXXXXX.tar.gz)',
                      curl, tar, 'rm -f "$archive"'].join("\n")
            exec(script, { timeout: ImportTransfer::IMPORT_EXTRACT_TIMEOUT_MS })
          end

          def remove_store_object_quietly(store, key, message)
            store.remove([key])
          rescue StandardError => e
            Support.log(@provider.send(:logger_obj), :warn, message, { key:, error: e })
          end
        end
      end
    end
  end
end
