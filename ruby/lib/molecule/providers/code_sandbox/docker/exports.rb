# frozen_string_literal: true

require_relative 'archive'
require_relative 'capacity'
require_relative 'egress'
require_relative 'endpoint'
require_relative 'hibernate'
require_relative 'inspect'
require_relative 'request'
require_relative 'retry'
require_relative 'support'
require_relative 'templates'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Class-level exported helper functions matching the TypeScript package exports.
        module Exports
          def create_provider(config = nil, **) = new(config, **)
          def provider = @provider ||= create_provider
          def reset_provider! = (@provider = nil)

          def assert_no_stream_error(response, operation) = Request.assert_no_stream_error(response, operation)
          def resolve_publish_ports(ports = nil) = Endpoint.resolve_publish_ports(ports)
          def parse_docker_host(value) = Endpoint.parse_docker_host(value)
          def resolve_docker_endpoint(config, env: ENV) = Endpoint.resolve_docker_endpoint(config, env:)
          def assert_container_id(id) = Endpoint.assert_container_id(id)
          def shell_quote(str) = Support.shell_quote(str)

          def with_transient_retry(operation = nil, opts = nil, **, &)
            Retry.with_transient_retry(operation, opts, **, &)
          end

          def export_container_files(ctx, container_id, path)
            Archive.export_container_files(ctx, container_id, path)
          end

          def import_container_files(ctx, container_id, path, archive)
            Archive.import_container_files(ctx, container_id, path, archive)
          end

          def measure_docker_capacity(ctx) = Capacity.measure_docker_capacity(ctx)
          def build_probe_script(targets, timeout_ms) = Egress.build_probe_script(targets, timeout_ms)
          def build_listener_script(port, timeout_ms) = Egress.build_listener_script(port, timeout_ms)
          def verify_docker_egress(ctx) = Egress.verify_docker_egress(ctx)

          def checkpoint_name(container_id) = Hibernate.checkpoint_name(container_id)
          def hibernate_container(ctx, container_id) = Hibernate.hibernate_container(ctx, container_id)
          def resume_container(ctx, container_id) = Hibernate.resume_container(ctx, container_id)

          def to_descriptor(ctx, info) = Inspect.to_descriptor(ctx, info)
          def describe_container(ctx, id) = Inspect.describe_container(ctx, id)
          def find_containers(ctx, query = nil) = Inspect.find_containers(ctx, query)
          def list_docker_volumes(ctx, options = nil) = Inspect.list_docker_volumes(ctx, options)

          def update_container_resources(ctx, container_id, resources)
            Inspect.update_container_resources(ctx, container_id, resources)
          end

          def assert_template_id(template_id) = Templates.assert_template_id(template_id)
          def commit_template(ctx, options) = Templates.commit_template(ctx, options)
          def get_template(ctx, template_id) = Templates.get_template(ctx, template_id)
          def list_templates(ctx, options = nil) = Templates.list_templates(ctx, options)
          def remove_template(ctx, template_id) = Templates.remove_template(ctx, template_id)
          def delete_template(ctx, template_id) = Templates.remove_template(ctx, template_id)
          def publish_template(ctx, template_id) = Templates.publish_template(ctx, template_id)
          def fetch_template(ctx, template_id) = Templates.fetch_template(ctx, template_id)
        end
      end
    end
  end
end
