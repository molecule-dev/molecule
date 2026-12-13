# frozen_string_literal: true

require 'json'
require 'time'
require 'uri'
require_relative 'request'
require_relative 'support'
require_relative 'template_capture'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Registry push/pull/tag operations for sharing Docker sandbox templates across hosts.
        module TemplateRegistry
          REGISTRY_TIMEOUT_MS = 300_000
          NO_REGISTRY_ERR = 'No shared template store is configured for the Docker sandbox provider. ' \
                            'Set `templateRegistry` (or SANDBOX_TEMPLATE_REGISTRY) to a Docker registry ' \
                            'host to publish and fetch templates across hosts.'

          module_function

          def assert_registry(ctx)
            raise NO_REGISTRY_ERR if Support.fetch_key(ctx, :registry).to_s.empty?
          end

          def remote_repo(ctx)
            "#{Support.fetch_key(ctx, :registry)}/#{Support.fetch_key(ctx, :repository)}"
          end

          def publish_template(ctx, template_id)
            assert_registry(ctx)
            template = Templates.get_template(ctx, template_id)
            raise "Cannot publish template \"#{template_id}\": it does not exist locally" unless template

            tag_image(ctx, template[:ref], remote_repo(ctx), template_id)
            push_image(ctx, remote_repo(ctx), template_id)
            nil
          end

          def fetch_template(ctx, template_id)
            assert_registry(ctx)
            remote = remote_repo(ctx)
            return nil unless pull_image?(ctx, remote, template_id)

            tag_image(ctx, "#{remote}:#{template_id}", Support.fetch_key(ctx, :repository), template_id)
            Templates.get_template(ctx, template_id)
          end

          def tag_image(ctx, source_ref, target_repo, tag)
            path = "/images/#{Support.encode_component(source_ref)}/tag" \
                   "?repo=#{Support.encode_component(target_repo)}&tag=#{Support.encode_component(tag)}"
            Support.invoke_request(Support.fetch_key(ctx, :request), path, 'POST')
          end

          def push_image(ctx, remote, template_id)
            auth = Support.opt(ctx, :registryAuth, :registry_auth)
            path = "/images/#{Support.encode_component(remote)}/push?tag=#{Support.encode_component(template_id)}"
            pushed = Support.invoke_request(Support.fetch_key(ctx, :request), path, 'POST', nil,
                                            { timeout_ms: REGISTRY_TIMEOUT_MS, headers: { 'X-Registry-Auth' => auth } })
            Request.assert_no_stream_error(pushed, "push of #{remote}:#{template_id}")
          end

          def pull_image?(ctx, remote, template_id)
            auth = Support.opt(ctx, :registryAuth, :registry_auth)
            path = "/images/create?fromImage=#{Support.encode_component(remote)}" \
                   "&tag=#{Support.encode_component(template_id)}"
            pulled = Support.invoke_request(Support.fetch_key(ctx, :request), path, 'POST', nil,
                                            { timeout_ms: REGISTRY_TIMEOUT_MS, headers: { 'X-Registry-Auth' => auth } })
            Request.assert_no_stream_error(pulled, "pull of #{remote}:#{template_id}")
            true
          rescue StandardError => e
            return false if /manifest unknown|not found|\b404\b/i.match?(e.message.to_s)

            raise
          end
        end

        # Projects inspected and listed Docker images into Molecule SandboxTemplate hashes.
        module TemplateProjection
          module_function

          def from_inspect(ctx, image, template_id, ref)
            prefix = Support.opt(ctx, :labelPrefix, :label_prefix)
            labels = extract_string_map(Support.dig_field(image, :Config, :Labels))
            in_use = TemplateCapture.in_use_image_refs(ctx)
            build_record(
              id: labels["#{prefix}.template.id"] || template_id, ref:,
              created_at: Support.fetch_key(image, :Created) || '', size: Support.fetch_key(image, :Size),
              label: labels["#{prefix}.template.label"],
              in_use: TemplateCapture.in_use?(in_use, ref, Support.fetch_key(image, :Id))
            )
          end

          def project_image_tags(ctx, image, in_use, id_prefix)
            repo = Support.fetch_key(ctx, :repository)
            prefix = Support.opt(ctx, :labelPrefix, :label_prefix)
            labels = extract_string_map(Support.fetch_key(image, :Labels))
            Array(Support.fetch_key(image, :RepoTags)).filter_map do |tag|
              next unless tag.start_with?("#{repo}:")

              id = labels["#{prefix}.template.id"] || tag[(repo.length + 1)..]
              next if id_prefix && !id.start_with?(id_prefix)

              project_listed(image, labels, prefix, { id:, tag:, in_use: })
            end
          end

          def project_listed(image, labels, prefix, meta)
            created = Support.fetch_key(image, :Created)
            created_at = created.is_a?(Numeric) ? Time.at(created).utc.iso8601(3) : ''
            build_record(
              id: meta[:id], ref: meta[:tag], created_at:, size: Support.fetch_key(image, :Size),
              label: labels["#{prefix}.template.label"],
              in_use: TemplateCapture.in_use?(meta[:in_use], meta[:tag], Support.fetch_key(image, :Id))
            )
          end

          def build_record(attrs)
            size = attrs[:size]
            rec = { id: attrs[:id], ref: attrs[:ref], createdAt: attrs[:created_at],
                    sizeBytes: size.is_a?(Numeric) ? size : nil, inUse: attrs[:in_use] }
            rec[:label] = attrs[:label] if attrs[:label] && !attrs[:label].empty?
            rec
          end

          def extract_string_map(raw) = raw.is_a?(Hash) ? raw.transform_keys(&:to_s) : {}
        end

        # Local template commit, lookup, listing, and deletion operations.
        module Templates
          VALID_TEMPLATE_ID = /\A[A-Za-z0-9_][A-Za-z0-9._-]{0,110}\z/
          VALID_TEMPLATE_ID_JS = '/^[A-Za-z0-9_][A-Za-z0-9._-]{0,110}$/'
          COMMIT_TIMEOUT_MS = 300_000

          module_function

          def assert_template_id(template_id)
            return if template_id.is_a?(String) && VALID_TEMPLATE_ID.match?(template_id)

            raise "Invalid template id #{JSON.generate(template_id.to_s[0, 32])}: must match " \
                  "#{VALID_TEMPLATE_ID_JS} so it can be used verbatim as a Docker tag. " \
                  'Ids are rejected rather than sanitized, because sanitizing would let two ' \
                  'distinct ids collide onto one template.'
          end

          def template_ref(ctx, template_id) = "#{Support.fetch_key(ctx, :repository)}:#{template_id}"

          def commit_template(ctx, options)
            template_id = Support.opt(options, :templateId, :template_id)
            assert_template_id(template_id)
            paths = Array(Support.opt(options, :capturePaths, :capture_paths))
            paths.each { |p| TemplateCapture.assert_capture_path(p) }
            run_capture_and_commit(ctx, options, template_id, paths)
            read_committed_template(ctx, template_id)
          end

          def run_capture_and_commit(ctx, options, template_id, paths)
            label = Support.fetch_key(options, :label)
            sandbox_id = Support.opt(options, :sandboxId, :sandbox_id)
            capture_id = TemplateCapture.create_capture_container(ctx, template_id, label)
            Support.invoke_request(Support.fetch_key(ctx, :request), "/containers/#{capture_id}/start", 'POST')
            paths.each { |p| TemplateCapture.copy_path_into_capture(ctx, sandbox_id, capture_id, p) }
            commit_capture_container(ctx, capture_id, template_id, label)
          ensure
            TemplateCapture.remove_container(ctx, capture_id) if capture_id
          end

          def commit_capture_container(ctx, capture_id, template_id, label)
            params = { container: capture_id, repo: Support.fetch_key(ctx, :repository),
                       tag: template_id, pause: 'false' }
            params[:comment] = label if label && !label.empty?
            Support.invoke_request(Support.fetch_key(ctx, :request), "/commit?#{URI.encode_www_form(params)}",
                                   'POST', nil, { timeout_ms: COMMIT_TIMEOUT_MS })
          end

          def read_committed_template(ctx, template_id)
            template = get_template(ctx, template_id)
            return template if template

            raise "Template \"#{template_id}\" was committed as #{template_ref(ctx, template_id)} " \
                  'but cannot be read back'
          end

          def get_template(ctx, template_id)
            assert_template_id(template_id)
            ref = template_ref(ctx, template_id)
            image = fetch_image_json(ctx, ref)
            image ? TemplateProjection.from_inspect(ctx, image, template_id, ref) : nil
          end

          def fetch_image_json(ctx, ref)
            Support.invoke_request(Support.fetch_key(ctx, :request), "/images/#{Support.encode_component(ref)}/json")
          rescue StandardError => e
            return nil if /\b404\b|no such image/i.match?(e.message.to_s)

            raise
          end

          def list_templates(ctx, options = nil)
            repo = Support.fetch_key(ctx, :repository)
            filters = Support.encode_component(JSON.generate({ reference: ["#{repo}:*"] }))
            images = Support.invoke_request(Support.fetch_key(ctx, :request), "/images/json?filters=#{filters}")
            in_use = TemplateCapture.in_use_image_refs(ctx)
            id_prefix = Support.opt(options, :idPrefix, :id_prefix)
            Array(images).flat_map { |img| TemplateProjection.project_image_tags(ctx, img, in_use, id_prefix) }
          end

          def remove_template(ctx, template_id)
            template = get_template(ctx, template_id)
            return nil unless template
            if template[:inUse]
              raise "Refusing to remove template \"#{template_id}\" (#{template[:ref]}): a sandbox is still " \
                    'backed by it, and removing it would destroy that sandbox.'
            end

            Support.invoke_request(Support.fetch_key(ctx, :request),
                                   "/images/#{Support.encode_component(template[:ref])}", 'DELETE')
            nil
          end

          def delete_template(ctx, template_id) = remove_template(ctx, template_id)
          def publish_template(ctx, template_id) = TemplateRegistry.publish_template(ctx, template_id)
          def fetch_template(ctx, template_id) = TemplateRegistry.fetch_template(ctx, template_id)
        end
      end
    end
  end
end
