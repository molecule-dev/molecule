# frozen_string_literal: true

require 'securerandom'
require_relative 'http_transport'
require_relative 'types'
require_relative 'utilities'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Direct-import shell script assembly and receiver limit error parsing.
        module DirectImportScript
          module_function

          def build(path, pull_url, seconds, limits)
            [
              *preamble_lines(limits),
              *download_and_unpack_lines(pull_url, seconds, limits),
              *inspect_and_extract_lines(path, limits)
            ].join("\n")
          end

          def preamble_lines(limits)
            [*preamble_fn_lines(limits[:max_archive]), *preamble_scratch_lines(limits[:max_archive])]
          end

          def preamble_fn_lines(max_archive)
            [
              'set -e',
              'limit() { printf \'mol-import-limit %s %s %s\n\' "$1" "$2" "$3"; exit 65; }',
              'not_started() { if [ "$1" -eq 153 ] || [ "$1" -eq 63 ]; then limit "$2" over ' \
              "#{max_archive}; fi; if [ \"$1\" -gt 128 ]; then exit 74; fi; " \
              "exit #{ImportTransfer::IMPORT_NOT_STARTED_EXIT}; }"
            ]
          end

          def preamble_scratch_lines(max_archive)
            blocks = (max_archive.to_f / 512.0).ceil
            [
              'scratch=$(mktemp -d /tmp/mol-import-XXXXXX) || not_started $?',
              'trap \'rm -rf "$scratch"\' EXIT', "trap 'exit 124' HUP INT TERM",
              'archive="$scratch/archive.gz"', 'unpacked="$scratch/archive.tar"',
              "ulimit -f #{blocks} || not_started $?"
            ]
          end

          def download_and_unpack_lines(pull_url, seconds, limits)
            max_arch = limits[:max_archive]
            [
              curl_download_line(pull_url, seconds, max_arch),
              size_guard_line('"$archive"', 'compressed', max_arch),
              'gzip -dc "$archive" > "$unpacked" || not_started $? tar',
              size_guard_line('"$unpacked"', 'tar', max_arch)
            ]
          end

          def curl_download_line(pull_url, seconds, max_arch)
            "curl --fail --silent --show-error --connect-timeout 10 --max-time #{seconds} " \
              "--max-filesize #{max_arch} -o \"$archive\" #{Utilities.shell_quote(pull_url)} " \
              '2>/dev/null || not_started $? compressed'
          end

          def size_guard_line(file_ref, label, max_arch)
            "bytes=$(stat -c %s #{file_ref}) || not_started $?; " \
              "[ \"$bytes\" -le #{max_arch} ] || limit #{label} \"$bytes\" #{max_arch}"
          end

          def inspect_and_extract_lines(path, limits)
            [*inspect_members_lines(limits[:max_bytes]), *extract_members_lines(path, limits[:after_extract])]
          end

          def inspect_members_lines(max_bytes)
            awk_body = "$1 !~ /^[-dlh]/ || $3 !~ /^[0-9]+$/ { exit 66 } { bytes += $3; if (bytes > #{max_bytes}) " \
                       "{ printf \"mol-import-limit members %.0f #{max_bytes}\\n\", bytes; exit 65 } }"
            [
              'LC_ALL=C tar --numeric-owner --quoting-style=escape -tvf "$unpacked" ' \
              '> "$scratch/members" || not_started $?',
              "awk '#{awk_body}' \"$scratch/members\" || exit $?"
            ]
          end

          def extract_members_lines(path, after_extract)
            [
              "echo #{ImportTransfer::IMPORT_EXTRACTING_MARKER}",
              "mkdir -p #{Utilities.shell_quote(path)}",
              "tar -C #{Utilities.shell_quote(path)} --no-same-owner --no-same-permissions -xf \"$unpacked\"",
              after_extract || ':'
            ]
          end

          def size_limit_error(stdout, limits)
            match = /^mol-import-limit (compressed|tar|members) (over|\d+) (\d+)$/.match(stdout.to_s)
            detail = format_limit_detail(match)
            msg = "importFilesFrom: the archive exceeds the transfer size limit (#{detail}" \
                  "file-content limit #{limits[:max_bytes]} bytes; archive limit #{limits[:max_archive]} bytes). " \
                  'Reduce the artifact or its file count before retrying.'
            CausedError.new(msg, cause: nil, code: 'SANDBOX_TRANSFER_SIZE_LIMIT')
          end

          def format_limit_detail(match)
            return '' unless match

            label = ImportTransfer::LIMIT_LABELS[match[1]]
            amount = match[2] == 'over' ? "more than #{match[3]} " : "#{match[2]} "
            "#{label}: #{amount}bytes; limit #{match[3]} bytes; "
          end
        end

        # Source export and optional store staging for DirectImporter.
        module DirectImportStaging
          private

          def export_from_source!(deadline)
            Support.check_aborted!(@limits[:signal])
            opts = { maxBytes: @limits[:max_bytes], timeoutMs: @limits[:timeout_ms] }
            opts[:maxArchiveBytes] = @limits[:max_archive] if @limits[:explicit_max_archive]
            method_name = @source.respond_to?(:export_archive) ? :export_archive : :exportArchive
            archive = @source.public_send(method_name, @source_path, opts)
            Support.check_aborted!(@limits[:signal])
            validate_archive_lease!(archive, deadline)
            archive
          end

          def validate_archive_lease!(archive, deadline)
            expires_at = archive[:expiresAt] || archive['expiresAt']
            raise 'invalid read lease deadline' unless Support.positive_safe_int?(expires_at) && expires_at <= deadline
            raise 'read lease expired' if expires_at <= now_ms
          end

          def stage_or_direct_url(deadline)
            url = @archive[:url] || @archive['url']
            expires_at = @archive[:expiresAt] || @archive['expiresAt']
            return [url, expires_at] unless @store && @staged_key

            @stage = 'store'
            [stage_into_store!(url, deadline), deadline]
          end

          def stage_into_store!(source_url, deadline)
            signal = store_transfer_signal(deadline)
            res = fetch_source_archive(source_url, signal)
            length = validate_source_read!(res)
            @staging = true
            @store.put_stream(@staged_key, exact_length_enum(res[:body], length), length, signal)
            Support.check_aborted!(@limits[:signal])
            @store.presign_get(@staged_key, remaining_presign_seconds(deadline))
          end

          def store_transfer_signal(deadline)
            AbortSignal.any([AbortSignal.timeout([deadline - now_ms, 1].max), @limits[:signal]])
          end

          def remaining_presign_seconds(deadline) = ((deadline - now_ms) / 1000.0).ceil

          def fetch_source_archive(source_url, signal)
            HttpTransport.invoke(@provider.send(:external_fetch), source_url,
                                 method: 'GET', signal:, redirect: 'error',
                                 headers: { 'accept-encoding' => 'identity' })
          end

          def validate_source_read!(res)
            length = parse_content_length(res[:headers])
            valid = res[:ok] && !res[:body].nil? &&
                    Support.non_negative_safe_int?(length) && length <= @limits[:max_archive]
            raise 'source read refused or over the size limit' unless valid

            length
          end

          def parse_content_length(headers)
            raw = HttpTransport.header_value(headers, 'content-length')
            raw && /\A\d+\z/.match?(raw.to_s.strip) ? raw.to_s.strip.to_i : nil
          end

          def exact_length_enum(body, length)
            Enumerator.new do |yielder|
              seen = stream_exact_chunks(body, length, yielder)
              raise 'the source read ended before its declared length' unless seen == length
            end
          end

          def stream_exact_chunks(body, length, yielder)
            seen = 0
            (body.is_a?(String) ? [body] : body).each do |chunk|
              bytes = chunk.to_s.b
              seen += bytes.bytesize
              raise 'the source read ran past its declared length' if seen > length

              yielder << bytes
            end
            seen
          end
        end

        # Direct sandbox-to-sandbox archive transfer (import_files_from) with receiver-side size bounds.
        module ImportTransfer
          IMPORT_EXTRACT_TIMEOUT_MS = 55_000
          IMPORT_NOT_STARTED_EXIT = 75
          IMPORT_EXTRACTING_MARKER = 'mol-import-extracting'
          LIMIT_LABELS = { 'compressed' => 'compressed archive', 'tar' => 'uncompressed tar',
                           'members' => 'file content' }.freeze

          # Encapsulates one direct-import run with guaranteed source disposal and staged object cleanup.
          class DirectImporter
            include DirectImportStaging

            def initialize(sandbox, provider, transfer)
              @sandbox = sandbox
              @provider = provider
              @path = transfer[:path]
              @source = transfer[:source]
              @source_path = transfer[:source_path]
              @limits = transfer[:limits]
              init_transfer_state
            end

            def run
              deadline = now_ms + @limits[:timeout_ms]
              @archive = export_from_source!(deadline)
              pull_url, pull_expires_at = stage_or_direct_url(deadline)
              execute_machine_pull!(pull_url, deadline, pull_expires_at)
              true
            rescue StandardError => e
              handle_transfer_error!(e)
              false
            ensure
              cleanup_resources
            end

            private

            def init_transfer_state
              @store = @provider.send(:template_context)[:store]
              @stage = 'source'
              @staging = @extracting = false
              @archive = nil
              @staged_key = build_staged_key
            end

            def now_ms = Support.now_ms(@provider.send(:now_clock))

            def build_staged_key
              return nil unless @store.respond_to?(:put_stream)

              "#{@store.prefix}/.imports/#{@sandbox.machine_id}-#{SecureRandom.uuid}.tar.gz"
            end

            def execute_machine_pull!(pull_url, deadline, pull_expires_at)
              @stage = 'machine'
              remaining = [IMPORT_EXTRACT_TIMEOUT_MS, deadline - now_ms, pull_expires_at - now_ms].min
              raise 'read lease expired' if remaining <= 0

              seconds = remaining / 1000.0
              @extracting = true
              cmd = "timeout --signal=TERM #{seconds}s sh -c " \
                    "#{Utilities.shell_quote(DirectImportScript.build(@path, pull_url, seconds, @limits))}"
              interpret_pull_result!(@sandbox.exec(cmd, { timeout: remaining }))
            end

            def interpret_pull_result!(result)
              started = result[:stdout].to_s.include?(IMPORT_EXTRACTING_MARKER)
              handle_pre_extract_exit!(result, started) unless started
              return if result[:exitCode].zero?

              raise CausedError.new('importFilesFrom: download/extraction/finalization failed', cause: nil)
            end

            def handle_pre_extract_exit!(result, _started)
              case result[:exitCode]
              when IMPORT_NOT_STARTED_EXIT
                @extracting = false
                raise 'the Machine could not pull or read the archive'
              when 65 then raise DirectImportScript.size_limit_error(result[:stdout], @limits)
              when 66 then raise CausedError.new('importFilesFrom: unsupported archive member type', cause: nil)
              end
            end

            def handle_transfer_error!(error)
              if Support.signal_aborted?(@limits[:signal])
                raise CausedError.new('importFilesFrom: transfer aborted', cause: nil)
              end

              raise_post_extract_error!(error) if @extracting

              Support.log(@provider.send(:logger_obj), :warn,
                          'Direct archive transfer unavailable before extraction; using the relay', { stage: @stage })
              nil
            end

            def raise_post_extract_error!(error)
              raise error if error.is_a?(StandardError) && error.message.start_with?('importFilesFrom: ')

              raise CausedError.new('importFilesFrom: download/extraction/finalization failed', cause: nil)
            end

            def cleanup_resources
              cleanup_staged_object
              dispose_source_archive
            end

            def cleanup_staged_object
              return unless @staging && @store && @staged_key

              @store.remove([@staged_key])
            rescue StandardError => e
              Support.log(@provider.send(:logger_obj), :warn,
                          'Could not remove the staged direct import object', { key: @staged_key, error: e })
            end

            def dispose_source_archive
              return unless @archive

              disposer = @archive[:dispose] || @archive['dispose']
              disposer&.call
            rescue StandardError
              Support.log(@provider.send(:logger_obj), :warn, 'Could not remove the direct import source archive')
            end
          end

          def import_files_from(path, source, source_path, options)
            return false unless export_archive_callable?(source)

            limits = validate_transfer_limits!(options)
            DirectImporter.new(self, @provider, { path:, source:, source_path:, limits: }).run
          end

          private

          def export_archive_callable?(source)
            source.respond_to?(:export_archive) || source.respond_to?(:exportArchive)
          end

          def validate_transfer_limits!(options)
            max_bytes = Support.fetch_opt(options, :maxBytes, :max_bytes)
            raw_arch = Support.fetch_opt(options, :maxArchiveBytes, :max_archive_bytes)
            max_archive = raw_arch.nil? ? max_bytes : raw_arch
            timeout_ms = Support.fetch_opt(options, :timeoutMs, :timeout_ms)
            assert_positive_limits!(max_bytes, max_archive, timeout_ms)
            { max_bytes:, max_archive:, explicit_max_archive: !raw_arch.nil?, timeout_ms:,
              signal: Support.fetch_opt(options, :signal),
              after_extract: Support.fetch_opt(options, :afterExtract, :after_extract) }
          end

          def assert_positive_limits!(max_bytes, max_archive, timeout_ms)
            valid = Support.positive_safe_int?(max_bytes) && Support.positive_safe_int?(max_archive) &&
                    timeout_ms.is_a?(Numeric) && timeout_ms.finite? && timeout_ms.positive?
            raise 'importFilesFrom: positive size and timeout limits are required' unless valid
          end
        end
      end
    end
  end
end
