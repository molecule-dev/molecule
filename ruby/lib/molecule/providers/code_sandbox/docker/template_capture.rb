# frozen_string_literal: true

require 'json'
require_relative 'support'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Throwaway capture container and template in-use resolution helpers.
        module TemplateCapture
          TRANSFER_TIMEOUT_MS = 600_000
          CAPTURE_HOST_CONFIG = {
            NetworkMode: 'none', AutoRemove: false, RestartPolicy: { Name: '' }, CapDrop: ['ALL'],
            CapAdd: %w[CHOWN SETGID SETUID].freeze, SecurityOpt: ['no-new-privileges'].freeze,
            Memory: 2 * 1024 * 1024 * 1024, MemorySwap: 2 * 1024 * 1024 * 1024, PidsLimit: 256
          }.freeze

          module_function

          def assert_capture_path(path)
            return if path.is_a?(String) && %r{\A/[^\0'"`$\\\n]*\z}.match?(path) && !path.include?('..')

            raise "Invalid capture path #{JSON.generate(path.to_s[0, 64])}: must be absolute"
          end

          def parent_of(path)
            trimmed = path.end_with?('/') && path.length > 1 ? path[0...-1] : path
            index = trimmed.rindex('/')
            index.nil? || index <= 0 ? '/' : trimmed[0...index]
          end

          def create_capture_container(ctx, template_id, label)
            capture_name = "mol-capture-#{template_id}"
            remove_container(ctx, capture_name)
            path = "/containers/create?name=#{capture_name}"
            body = capture_container_body(ctx, template_id, label)
            created = Support.invoke_request(Support.fetch_key(ctx, :request), path, 'POST', body)
            Support.fetch_key(created, :Id)
          end

          def capture_container_body(ctx, template_id, label)
            prefix = Support.opt(ctx, :labelPrefix, :label_prefix)
            labels = { "#{prefix}.template.id" => template_id }
            labels["#{prefix}.template.label"] = label if label && !label.empty?
            { Image: Support.opt(ctx, :baseImage, :base_image), Cmd: ['tail', '-f', '/dev/null'],
              Labels: labels, HostConfig: CAPTURE_HOST_CONFIG }
          end

          def copy_path_into_capture(ctx, sandbox_id, capture_id, path)
            parent = parent_of(path)
            exec_in_container(ctx, capture_id, "mkdir -p '#{parent}'")
            stream_archive_between(ctx, sandbox_id, capture_id, path, parent)
            exec_in_container(ctx, capture_id,
                              "find '#{path}' -type f -perm /6000 -exec chmod a-s {} + 2>/dev/null; exit 0")
          end

          def stream_archive_between(ctx, sandbox_id, capture_id, path, parent)
            src = "/containers/#{sandbox_id}/archive?path=#{Support.encode_component(path)}"
            dst = "/containers/#{capture_id}/archive?path=#{Support.encode_component(parent)}"
            archive = Support.invoke_positional(Support.fetch_key(ctx, :download), src, TRANSFER_TIMEOUT_MS)
            Support.invoke_positional(Support.fetch_key(ctx, :upload), dst, archive, TRANSFER_TIMEOUT_MS)
          end

          def exec_in_container(ctx, container_id, command)
            req = Support.fetch_key(ctx, :request)
            created = Support.invoke_request(req, "/containers/#{container_id}/exec", 'POST',
                                             { Cmd: ['sh', '-c', command], AttachStdout: true, AttachStderr: true })
            exec_id = Support.fetch_key(created, :Id)
            Support.invoke_request(req, "/exec/#{exec_id}/start", 'POST', { Detach: false, Tty: false })
            inspected = Support.invoke_request(req, "/exec/#{exec_id}/json")
            code = Support.fetch_key(inspected, :ExitCode)
            return if code.is_a?(Integer) && code.zero?

            raise "Command failed inside capture container (exit #{code.nil? ? 'null' : code}): #{command}"
          end

          def remove_container(ctx, ref)
            Support.invoke_request(Support.fetch_key(ctx, :request), "/containers/#{ref}?force=true", 'DELETE')
          rescue StandardError => e
            Support.log_event(ctx, :debug, 'Capture container removal failed (it may already be gone)',
                              { ref:, error: e })
          end

          def in_use_image_refs(ctx)
            containers = Support.invoke_request(Support.fetch_key(ctx, :request), '/containers/json?all=true')
            collect_refs(containers)
          rescue StandardError => e
            Support.log_event(ctx, :warn, 'Could not list containers to determine template usage — assuming in use',
                              { error: e })
            nil
          end

          def collect_refs(containers)
            refs = Set.new
            Array(containers).each do |container|
              img = Support.fetch_key(container, :Image)
              img_id = Support.fetch_key(container, :ImageID)
              refs.add(img) if img && !img.empty?
              refs.add(img_id.sub(/\Asha256:/, '')) if img_id && !img_id.empty?
            end
            refs
          end

          def in_use?(in_use_refs, ref, image_id)
            return true if in_use_refs.nil? || in_use_refs.include?(ref)

            bare = image_id.to_s.sub(/\Asha256:/, '')
            in_use_refs.any? { |used| used == bare || bare.start_with?(used) || used.start_with?(bare) }
          end
        end
      end
    end
  end
end
