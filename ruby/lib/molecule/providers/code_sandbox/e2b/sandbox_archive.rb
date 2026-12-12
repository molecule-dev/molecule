# frozen_string_literal: true

require 'securerandom'
require 'uri'
require_relative 'errors'

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        # Archive path validation, ls parsing, and signed download verification helpers.
        module ArchiveHelpers
          module_function

          def parse_export_path(path, label)
            trimmed = path.to_s.sub(%r{/+\z}, '')
            parent, name = split_dir_path(trimmed)
            invalid = !trimmed.start_with?('/') || name.empty? || invalid_archive_segment?(label, name)
            raise Error, invalid_path_message(path, label) if invalid

            [trimmed, parent, name]
          end

          def split_dir_path(trimmed)
            slash = trimmed.rindex('/')
            parent = slash.nil? || slash <= 0 ? '/' : trimmed[0...slash]
            [parent, slash ? trimmed[(slash + 1)..] : '']
          end

          def invalid_archive_segment?(label, name) = label == 'exportArchive' && %w[. ..].include?(name)

          def invalid_path_message(path, label)
            return 'exportArchive: path must be an absolute directory below "/"' if label == 'exportArchive'

            "exportFiles: path must be an absolute directory below \"/\" (got \"#{path}\")"
          end

          def validate_archive_limits(options)
            norm = Dispatch.normalize_hash(options)
            max_bytes = Dispatch.pick_opt(norm, :maxBytes, :max_bytes)
            max_archive = Dispatch.pick_opt(norm, :maxArchiveBytes, :max_archive_bytes, default: max_bytes)
            timeout_ms = Dispatch.pick_opt(norm, :timeoutMs, :timeout_ms)
            valid = positive_int?(max_bytes) && positive_int?(max_archive) && positive_finite?(timeout_ms)
            raise Error, 'exportArchive: positive size and timeout limits are required' unless valid

            { max_bytes:, max_archive:, timeout_ms: }
          end

          def positive_int?(val) = val.is_a?(Integer) && val.positive?
          def positive_finite?(val) = val.is_a?(Numeric) && val.finite? && val.positive?

          def build_archive_script(spec)
            q = Dispatch.method(:shell_quote)
            [
              'set -e', "archive=#{q.call(spec[:archive])}",
              "trap 'rm -f \"$archive\"' EXIT", "trap 'exit 124' HUP INT TERM",
              "bytes=$(du -sb -- #{q.call(spec[:trimmed])})", 'bytes=${bytes%%[!0-9]*}',
              "[ \"$bytes\" -le #{spec[:max_bytes]} ] || exit 65",
              "tar -czf \"$archive\" -C #{q.call(spec[:parent])} -- #{q.call(spec[:name])}",
              "[ \"$(stat -c %s \"$archive\")\" -le #{spec[:max_archive]} ] || exit 65",
              'trap - EXIT'
            ].join("\n")
          end

          def validate_signed_url(url, now_ms, deadline)
            uri = URI.parse(url.to_s)
            params = URI.decode_www_form(uri.query.to_s).to_h
            exp_ms = parse_expiry_ms(params['signature_expiration'])
            valid = uri.scheme == 'https' && !params['signature'].to_s.empty? && exp_ms &&
                    exp_ms > now_ms && exp_ms <= deadline
            raise Error, 'expiring file downloads unavailable' unless valid

            exp_ms
          end

          def parse_expiry_ms(raw)
            raw && /\A\d+\z/.match?(raw) ? raw.to_i * 1000 : nil
          end

          def parse_ls_line(line)
            parts = line.split(/\s+/)
            name, symlink_target = split_ls_name(line, Array(parts[6..]).join(' '))
            return nil if name.empty? || %w[. ..].include?(name)

            build_dir_entry(line, parts[4], name, symlink_target)
          end

          def split_ls_name(line, raw_name)
            return [raw_name, nil] unless line.start_with?('l')

            arrow_idx = raw_name.index(' -> ')
            return [raw_name, nil] unless arrow_idx

            [raw_name[0...arrow_idx], raw_name[(arrow_idx + 4)..]]
          end

          def build_dir_entry(line, size_str, name, symlink_target)
            entry = { name:, type: line.start_with?('d') ? 'directory' : 'file' }
            entry[:size] = size_str.to_i if size_str && /\A\d+\z/.match?(size_str)
            entry[:symlinkTarget] = symlink_target if symlink_target && !symlink_target.empty?
            entry
          end
        end

        # Signed expiring archive export mixin for E2B::Sandbox.
        module SandboxArchive
          def export_archive(path, options)
            trimmed, parent, name = ArchiveHelpers.parse_export_path(path, 'exportArchive')
            limits = ArchiveHelpers.validate_archive_limits(options)
            archive = "/tmp/mol-export-#{SecureRandom.uuid}.tar.gz"
            spec = limits.merge(archive:, trimmed:, parent:, name:, deadline: now_ms + limits[:timeout_ms])
            prepare_signed_archive(spec, build_archive_disposer(archive))
          end

          private

          def build_archive_disposer(archive)
            disposed = false
            lambda do
              return nil if disposed

              delete_file(archive)
              disposed = true
              nil
            rescue StandardError
              raise Error, 'exportArchive: source scratch cleanup failed', cause: nil
            end
          end

          def prepare_signed_archive(spec, dispose)
            assert_download_url_available!
            run_archive_script(spec)
            url, expires_at = sign_archive_download(spec[:archive], spec[:deadline])
            { url:, expiresAt: expires_at, dispose: }
          rescue StandardError
            best_effort_dispose(dispose)
            raise Error, 'exportArchive: archive preparation or signed read unavailable', cause: nil
          end

          def assert_download_url_available!
            call do |sbx|
              unless Dispatch.supports?(sbx, :download_url, :downloadUrl)
                raise Error, 'expiring file downloads unavailable'
              end
            end
          end

          def run_archive_script(spec)
            script = ArchiveHelpers.build_archive_script(spec)
            seconds = spec[:timeout_ms] / 1000.0
            cmd = "timeout --signal=TERM #{seconds}s sh -c #{Dispatch.shell_quote(script)}"
            res = run_command(cmd, spec[:timeout_ms] + 5_000)
            raise Error, 'archive preparation failed' unless res[:exitCode].zero?
          end

          def sign_archive_download(archive, deadline)
            ttl = ((deadline - now_ms) / 1000.0).floor
            raise Error, 'archive preparation exhausted the deadline' if ttl < 1

            url = request_download_url(archive, ttl)
            [url, ArchiveHelpers.validate_signed_url(url, now_ms, deadline)]
          end

          def request_download_url(archive, ttl)
            call { |sbx| Dispatch.invoke(sbx, %i[download_url downloadUrl], archive, { useSignatureExpiration: ttl }) }
          end

          def best_effort_dispose(dispose)
            dispose.call
          rescue StandardError
            nil
          end
        end
      end
    end
  end
end
