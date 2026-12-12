# frozen_string_literal: true

require 'json'
require 'time'
require_relative 'types'
require_relative 'utilities'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Shell script builders for in-sandbox template capture and restore.
        module TemplateScripts
          module_function

          def build_capture_command(paths, url, max_bytes)
            members = paths.map { |p| Utilities.shell_quote(Templates.archive_member(p)) }.join(' ')
            [*capture_archive_lines(members), *capture_upload_lines(url, max_bytes)].join("\n")
          end

          def capture_archive_lines(members)
            [
              'set -e',
              'archive=$(mktemp /tmp/mol-template-capture-XXXXXX.tar.gz)',
              "tar -C / --numeric-owner --owner=0 --group=0 --mode='a-s' --exclude='node_modules' " \
              "-czf \"$archive\" #{members} || tar_rc=$?",
              'if [ "${tar_rc:-0}" -eq 1 ]; then ' \
              "echo #{Utilities.shell_quote(Templates::TAR_CHANGED_MARKER)} >&2; fi",
              "if [ \"${tar_rc:-0}\" -gt 1 ]; then rm -f \"$archive\"; exit #{Templates::EXIT_TAR_FAILED}; fi"
            ]
          end

          def capture_upload_lines(url, max_bytes)
            [
              'bytes=$(wc -c < "$archive")',
              "if [ \"$bytes\" -gt #{max_bytes} ]; then rm -f \"$archive\"; " \
              "echo \"archive is $bytes bytes, over the #{max_bytes} byte limit\" >&2; " \
              "exit #{Templates::EXIT_ARCHIVE_TOO_LARGE}; fi",
              'curl --fail-with-body -sS --retry 3 --retry-connrefused --upload-file "$archive" ' \
              "#{Utilities.shell_quote(url)}",
              'rm -f "$archive"', 'printf %s "$bytes"'
            ]
          end

          def build_restore_command(paths, url)
            members = paths.map { |p| Utilities.shell_quote(Templates.archive_member(p)) }.join(' ')
            roots = paths.map { |p| Utilities.shell_quote(p) }.join(' ')
            [*restore_extract_lines(members, url), *restore_setuid_lines(roots)].join("\n")
          end

          def restore_extract_lines(members, url)
            [
              'set -e', 'umask 022',
              'archive=$(mktemp /tmp/mol-template-restore-XXXXXX.tar.gz)',
              "curl --fail-with-body -sS --retry 3 --retry-connrefused -o \"$archive\" #{Utilities.shell_quote(url)}",
              "tar -C / --no-same-owner --no-same-permissions -xzf \"$archive\" #{members}",
              'rm -f "$archive"'
            ]
          end

          def restore_setuid_lines(roots)
            [
              "find #{roots} -xdev -type f -perm /6000 -exec chmod a-s {} + 2>/dev/null || true",
              "leftover=$(find #{roots} -xdev -type f -perm /6000 -print 2>/dev/null | head -n 1 || true)",
              'if [ -n "$leftover" ]; then echo "setuid/setgid survived restore: $leftover" >&2; ' \
              "exit #{Templates::EXIT_SETUID_SURVIVED}; fi"
            ]
          end
        end

        # Manifest parsing, object grouping, and template projection helpers.
        module TemplateManifests
          module_function

          def group_by_template(store, objects)
            prefix_slash = "#{store.prefix}/"
            objects.each_with_object({}) { |obj, grouped| classify(obj, prefix_slash, grouped) }
          end

          def classify(obj, prefix_slash, grouped)
            key = obj[:key].to_s
            return unless key.start_with?(prefix_slash)

            rest = key[prefix_slash.length..]
            slash = rest.index('/')
            return unless slash&.positive?

            assign_slot(grouped[rest[0...slash]] ||= { leases: [] }, rest[(slash + 1)..], obj)
          end

          def assign_slot(entry, tail, obj)
            if tail == Templates::MANIFEST_OBJECT
              entry[:manifest] = obj
            elsif tail == Templates::ARCHIVE_OBJECT
              entry[:archive] = obj
            elsif tail.start_with?("#{Templates::LEASES_SEGMENT}/")
              entry[:leases] << obj
            end
          end

          def parse_manifest(body, template_id, ctx)
            parsed = JSON.parse(body, symbolize_names: true)
            return build_manifest(parsed, template_id) if valid_manifest?(parsed)

            ctx[:warn]&.call('Fly sandbox template manifest is unusable — treating the template as absent',
                             { templateId: template_id, schema: parsed.is_a?(Hash) ? parsed[:schema] : nil })
            nil
          rescue JSON::ParserError => e
            ctx[:warn]&.call('Fly sandbox template manifest is not valid JSON — treating the template as absent',
                             { templateId: template_id, error: e })
            nil
          end

          def valid_manifest?(parsed)
            parsed.is_a?(Hash) && parsed[:schema] == Templates::MANIFEST_SCHEMA &&
              parsed[:capturePaths].is_a?(Array) && !parsed[:capturePaths].empty?
          end

          def build_manifest(parsed, template_id)
            manifest = {
              schema: Templates::MANIFEST_SCHEMA,
              id: parsed[:id].is_a?(String) ? parsed[:id] : template_id,
              capturePaths: parsed[:capturePaths],
              createdAt: parsed[:createdAt].is_a?(String) ? parsed[:createdAt] : '',
              sizeBytes: parsed[:sizeBytes].is_a?(Numeric) ? parsed[:sizeBytes] : 0
            }
            manifest[:label] = parsed[:label] if parsed[:label].is_a?(String)
            manifest
          end

          def to_template(store, manifest, objects, in_use)
            created = resolve_created_at(manifest, objects)
            archive = objects[:archive]
            tpl = { id: manifest[:id], ref: Templates.template_ref(store, manifest[:id]), createdAt: created,
                    sizeBytes: archive ? archive[:size] : nil, inUse: in_use }
            tpl[:label] = manifest[:label] if manifest[:label] && !manifest[:label].empty?
            tpl
          end

          def resolve_created_at(manifest, objects)
            manifest[:createdAt].empty? ? (objects.dig(:archive, :lastModified) || '') : manifest[:createdAt]
          end
        end

        # Translated error builders for template capture failures.
        module TemplateCaptureErrors
          module_function

          def raise_no_capture_paths!
            raise Support.translate(
              'codeSandbox.flyio.error.noCapturePaths', nil,
              default: 'commitTemplate on Fly requires capturePaths: the template IS the archive of those ' \
                       'paths, so committing none would store an empty template that later boots successfully ' \
                       'into an empty workspace. Pass the project root, e.g. ["/workspace"].'
            )
          end

          def raise_capture_failed!(template_id, result)
            output = result[:stderr].to_s[0, 500]
            output = result[:stdout].to_s[0, 500] if output.empty?
            raise Support.translate(
              'codeSandbox.flyio.error.templateCaptureFailed',
              { templateId: template_id, exitCode: result[:exitCode].to_s, output: },
              default: 'Capturing template "{{templateId}}" failed inside the sandbox (exit {{exitCode}}): {{output}}'
            )
          end

          def raise_archive_missing!(template_id)
            raise Support.translate(
              'codeSandbox.flyio.error.templateArchiveMissing', { templateId: template_id },
              default: 'Template "{{templateId}}" reported a successful capture but no archive is in the store. ' \
                       'Check that the sandbox can reach the storage endpoint — an egress policy that does not ' \
                       'allow it will block the upload.'
            )
          end

          def raise_readback_failed!(store, template_id)
            raise Support.translate(
              'codeSandbox.flyio.error.templateReadBackFailed',
              { templateId: template_id, ref: Templates.template_ref(store, template_id) },
              default: 'Template "{{templateId}}" was written to {{ref}} but cannot be read back.'
            )
          end
        end

        # Capture execution and manifest commit workflow for templates.
        module TemplateCapture
          module_function

          def commit(ctx, options)
            template_id = Support.fetch_opt(options, :templateId, :template_id)
            Templates.assert_template_id(template_id)
            store = Templates.require_store(ctx)
            paths = validate_capture_paths!(Support.fetch_opt(options, :capturePaths, :capture_paths))
            perform(ctx, store, { template_id:, paths:, options:, key: Templates.archive_key(store, template_id) })
          end

          def validate_capture_paths!(paths)
            list = Array(paths)
            TemplateCaptureErrors.raise_no_capture_paths! if list.empty?
            list.each { |p| Templates.assert_capture_path(p) }
            list
          end

          def perform(ctx, store, job)
            sandbox_id = Support.fetch_opt(job[:options], :sandboxId, :sandbox_id)
            parsed = ctx[:parseSandboxId].call(sandbox_id)
            ctx[:ensureStarted].call(parsed[:app], parsed[:machineId])
            run_capture_exec(ctx, store, parsed, sandbox_id, job)
            stored = verify_captured_archive!(store, job[:template_id], job[:key])
            write_and_read_manifest(ctx, store, job, stored)
          end

          def run_capture_exec(ctx, store, parsed, sandbox_id, job)
            result = invoke_capture_command(ctx, store, parsed, job)
            warn_if_tar_changed(ctx, result, job[:template_id], sandbox_id)
            return if result[:exitCode].zero?

            discard(ctx, store, [job[:key]])
            TemplateCaptureErrors.raise_capture_failed!(job[:template_id], result)
          end

          def invoke_capture_command(ctx, store, parsed, job)
            url = store.presign_put(job[:key], ctx[:presignExpirySeconds])
            cmd = TemplateScripts.build_capture_command(job[:paths], url, ctx[:maxArchiveBytes])
            exec_with_discard(ctx, store, job[:key]) do
              ctx[:exec].call(parsed[:app], parsed[:machineId], cmd, ctx[:transferTimeoutMs])
            end
          end

          def exec_with_discard(ctx, store, key)
            yield
          rescue StandardError
            discard(ctx, store, [key])
            raise
          end

          def warn_if_tar_changed(ctx, result, template_id, sandbox_id)
            return unless result[:stderr].to_s.include?(Templates::TAR_CHANGED_MARKER)

            ctx[:warn]&.call(
              'Files changed while the Fly sandbox template was being archived — the template may hold a ' \
              'torn copy of them. Quiesce the sandbox before committing if that matters.',
              { templateId: template_id, sandboxId: sandbox_id }
            )
          end

          def verify_captured_archive!(store, template_id, key)
            store.head(key) || TemplateCaptureErrors.raise_archive_missing!(template_id)
          end

          def write_and_read_manifest(ctx, store, job, stored)
            manifest = new_manifest_hash(ctx, job, stored)
            exec_with_discard(ctx, store, job[:key]) do
              store.put_text(Templates.manifest_key(store, job[:template_id]), JSON.generate(manifest),
                             'application/json')
            end
            Templates.get_template(ctx, job[:template_id]) ||
              TemplateCaptureErrors.raise_readback_failed!(store, job[:template_id])
          end

          def new_manifest_hash(ctx, job, stored)
            label = Support.fetch_opt(job[:options], :label)
            manifest = { schema: Templates::MANIFEST_SCHEMA, id: job[:template_id], capturePaths: job[:paths],
                         createdAt: Support.now_time(ctx[:now]).iso8601(3), sizeBytes: stored[:size] }
            manifest[:label] = label if label && !label.empty?
            manifest
          end

          def discard(ctx, store, keys)
            store.remove(keys)
          rescue StandardError => e
            ctx[:warn]&.call('Failed to clean up a partial Fly sandbox template capture', { keys:, error: e })
          end
        end

        # Read, list, remove, and lease-tracking operations on templates in object storage.
        module TemplateStoreOps
          module_function

          def read(ctx, template_id)
            Templates.assert_template_id(template_id)
            store = Templates.require_store(ctx)
            objects = store.list("#{Templates.template_prefix(store, template_id)}/")
            entry = TemplateManifests.group_by_template(store, objects)[template_id]
            return nil unless entry && entry[:manifest]

            load_validated(ctx, store, template_id, entry)
          end

          def list(ctx, options)
            store = Templates.require_store(ctx)
            grouped = TemplateManifests.group_by_template(store, store.list("#{store.prefix}/"))
            filter = { id_prefix: options && Support.fetch_opt(options, :idPrefix, :id_prefix),
                       now: Support.now_ms(ctx[:now]) }
            grouped.filter_map { |id, entry| hydrate_listed(ctx, store, id, entry, filter) }
          end

          def remove(ctx, template_id)
            Templates.assert_template_id(template_id)
            store = Templates.require_store(ctx)
            objects = store.list("#{Templates.template_prefix(store, template_id)}/")
            return nil if objects.empty?

            entry = TemplateManifests.group_by_template(store, objects)[template_id]
            assert_not_in_use!(ctx, template_id, entry)
            store.remove(objects.map { |obj| obj[:key] })
            nil
          end

          def load_validated(ctx, store, template_id, entry)
            body = store.get_text(Templates.manifest_key(store, template_id))
            manifest = body && TemplateManifests.parse_manifest(body, template_id, ctx)
            return nil unless manifest
            return warn_missing_archive(ctx, template_id) unless entry[:archive]

            in_use = Templates.live_lease?(entry[:leases], lease_ttl_ms(ctx), Support.now_ms(ctx[:now]))
            { template: TemplateManifests.to_template(store, manifest, entry, in_use), manifest: }
          end

          def warn_missing_archive(ctx, template_id)
            ctx[:warn]&.call('Fly sandbox template has a manifest but no archive — treating it as absent',
                             { templateId: template_id })
            nil
          end

          def hydrate_listed(ctx, store, id, entry, filter)
            return nil unless listed_entry_eligible?(ctx, id, entry, filter[:id_prefix])

            body = store.get_text(Templates.manifest_key(store, id))
            manifest = body && TemplateManifests.parse_manifest(body, id, ctx)
            return nil unless manifest

            in_use = Templates.live_lease?(entry[:leases], lease_ttl_ms(ctx), filter[:now])
            TemplateManifests.to_template(store, manifest, entry, in_use)
          end

          def listed_entry_eligible?(ctx, id, entry, id_prefix)
            return false if id_prefix && !id.start_with?(id_prefix)
            return false unless entry[:manifest] && entry[:archive]
            return true if Templates::VALID_TEMPLATE_ID.match?(id)

            ctx[:warn]&.call('Ignoring an object-store key that is not a valid Fly sandbox template id', { id: })
            false
          end

          def lease_ttl_ms(ctx) = ctx[:transferTimeoutMs] + Templates::LEASE_GRACE_MS

          def assert_not_in_use!(ctx, template_id, entry)
            return unless entry && Templates.live_lease?(entry[:leases], lease_ttl_ms(ctx), Support.now_ms(ctx[:now]))

            raise Support.translate(
              'codeSandbox.flyio.error.templateInUse', { templateId: template_id },
              default: 'Refusing to remove template "{{templateId}}": a sandbox is restoring from it right now, ' \
                       'and removing it would fail that boot.'
            )
          end
        end

        # Warm-start template capture, restore, enumeration, and restore-lease tracking.
        module Templates
          VALID_TEMPLATE_ID = /\A[A-Za-z0-9_][A-Za-z0-9._-]{0,110}\z/
          MANIFEST_OBJECT = 'manifest.json'
          ARCHIVE_OBJECT = 'archive.tar.gz'
          LEASES_SEGMENT = 'leases'
          MANIFEST_SCHEMA = 1
          MAX_ARCHIVE_BYTES = 5 * 1024 * 1024 * 1024
          DEFAULT_TRANSFER_TIMEOUT_MS = 900_000
          DEFAULT_PRESIGN_EXPIRY_SECONDS = 3600
          LEASE_GRACE_MS = 120_000
          EXIT_ARCHIVE_TOO_LARGE = 90
          EXIT_SETUID_SURVIVED = 91
          EXIT_TAR_FAILED = 92
          TAR_CHANGED_MARKER = 'MOL_TAR_FILES_CHANGED'

          module_function

          def assert_template_id(template_id)
            return if VALID_TEMPLATE_ID.match?(template_id.to_s)

            raise Support.translate(
              'codeSandbox.flyio.error.badTemplateId',
              { templateId: template_id.to_s[0, 32], pattern: VALID_TEMPLATE_ID.inspect },
              default: 'Invalid template id "{{templateId}}": must match {{pattern}} so it can be used ' \
                       'verbatim as an object-storage key segment. Ids are rejected rather than sanitized, ' \
                       'because sanitizing would let two distinct ids collide onto one template.'
            )
          end

          def assert_capture_path(path)
            text = path.to_s
            return if text.start_with?('/') && !text.include?('..') && !/[\0\n\r*?\[\]]/.match?(text)

            raise Support.translate(
              'codeSandbox.flyio.error.badCapturePath', { path: text[0, 64] },
              default: 'Invalid capture path "{{path}}": must be an absolute path with no ".." segment ' \
                       'and no glob characters.'
            )
          end

          def archive_member(path) = path.to_s.sub(%r{\A/+}, '').sub(%r{/+\z}, '')
          def template_prefix(store, template_id) = "#{store.prefix}/#{template_id}"
          def manifest_key(store, template_id) = "#{template_prefix(store, template_id)}/#{MANIFEST_OBJECT}"
          def archive_key(store, template_id) = "#{template_prefix(store, template_id)}/#{ARCHIVE_OBJECT}"

          def lease_key(store, template_id, lease_id)
            "#{template_prefix(store, template_id)}/#{LEASES_SEGMENT}/#{lease_id}"
          end

          def template_ref(store, template_id) = "s3://#{store.bucket}/#{archive_key(store, template_id)}"

          def require_store(ctx)
            return ctx[:store] if ctx[:store]

            raise Support.translate(
              'codeSandbox.flyio.error.noTemplateStore', nil,
              default: 'No template store is configured for the Fly.io sandbox provider. Fly cannot commit ' \
                       'a running Machine to an image, so templates are tar archives in S3-compatible object ' \
                       'storage: set templateBucket/templateAccessKeyId/templateSecretAccessKey (or ' \
                       'BUCKET_NAME/AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, which `fly storage create` sets) ' \
                       'plus templateEndpoint (AWS_ENDPOINT_URL_S3) for a non-AWS endpoint such as Tigris.'
            )
          end

          def build_capture_command(paths, url, max_bytes)
            TemplateScripts.build_capture_command(paths, url, max_bytes)
          end

          def build_restore_command(paths, url) = TemplateScripts.build_restore_command(paths, url)

          def live_lease?(leases, ttl_ms, now_ms)
            Array(leases).any? { |lease| lease_is_live?(lease, ttl_ms, now_ms) }
          end

          def lease_is_live?(lease, ttl_ms, now_ms)
            raw = lease[:lastModified] || lease['lastModified']
            return true if raw.to_s.empty?

            (now_ms - (Time.iso8601(raw.to_s).to_f * 1000).to_i) < ttl_ms
          rescue ArgumentError
            true
          end

          def read_template(ctx, template_id) = TemplateStoreOps.read(ctx, template_id)

          def get_template(ctx, template_id)
            result = read_template(ctx, template_id)
            result ? result[:template] : nil
          end

          def list_templates(ctx, options = nil) = TemplateStoreOps.list(ctx, options)
          def commit_template(ctx, options) = TemplateCapture.commit(ctx, options)
          def remove_template(ctx, template_id) = TemplateStoreOps.remove(ctx, template_id)
          alias delete_template remove_template
          module_function :delete_template

          def acquire_restore_lease(ctx, template_id, lease_id)
            store = require_store(ctx)
            key = lease_key(store, template_id, lease_id)
            store.put_text(key, Support.now_time(ctx[:now]).iso8601(3), 'text/plain')
            key
          end

          def release_restore_lease(ctx, key)
            return unless ctx[:store]

            ctx[:store].remove([key])
          rescue StandardError => e
            ctx[:warn]&.call('Failed to release a Fly sandbox template restore lease — it will age out',
                             { key:, error: e })
          end
        end
      end
    end
  end
end
