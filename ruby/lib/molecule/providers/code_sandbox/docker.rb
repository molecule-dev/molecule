# frozen_string_literal: true

require 'json'
require_relative '../../secrets'
require_relative 'docker/archive'
require_relative 'docker/capacity'
require_relative 'docker/create_builder'
require_relative 'docker/egress'
require_relative 'docker/endpoint'
require_relative 'docker/exports'
require_relative 'docker/hibernate'
require_relative 'docker/inspect'
require_relative 'docker/mux_parser'
require_relative 'docker/operations'
require_relative 'docker/request'
require_relative 'docker/retry'
require_relative 'docker/sandbox'
require_relative 'docker/sandbox_files'
require_relative 'docker/spawn_handle'
require_relative 'docker/support'
require_relative 'docker/templates'
require_relative 'docker/transport'

Molecule::Secrets.register_package('@molecule/api-code-sandbox-docker')

module Molecule
  module Providers
    module CodeSandbox
      # Docker Engine API implementation of Molecule's SandboxProvider.
      class Docker
        extend Exports
        include Contexts
        include Operations

        HOSTING_CAPABILITIES = { longLived: true, routable: true }.freeze

        attr_reader :name, :hosting_capabilities, :preview_url_template, :logger, :sleeper, :clock

        def initialize(config = nil, **kwargs)
          cfg = Support.normalize_config(config, kwargs)
          @name = 'docker'
          @hosting_capabilities = HOSTING_CAPABILITIES
          @env = cfg[:env] || ENV
          @logger = cfg[:logger] || Molecule::Logger
          @sleeper = cfg[:sleeper] || Support.default_sleeper
          @clock = cfg[:clock] || Support.default_clock
          @random = cfg[:random]
          assign_config_fields(cfg)
          init_runtime_state(cfg)
        end

        def create(config)
          ensure_sandbox_network
          body = build_create_payload(config)
          res = create_container_with_retry(config, body)
          build_sandbox(Support.fetch_key(res, :Id), Support.opt(config, :projectId, :project_id))
        end

        def get(id)
          return nil unless valid_container_id?(id)

          fetch_sandbox_by_id(id)
        rescue StandardError => e
          return nil if e.respond_to?(:status) && e.status == 404

          raise
        end

        def read_only(id)
          desc = describe(id)
          desc && desc[:status] == 'running' ? ReadOnlyHandle.new(self, id) : nil
        end

        def list(_user_id = nil)
          filters = Support.encode_component(JSON.generate({ label: ["#{@label_prefix}.managed=true"] }))
          containers = docker_api("/containers/json?all=true&filters=#{filters}")
          Array(containers).map { |c| sandbox_from_list_entry(c) }
        end

        def destroy(id)
          Endpoint.assert_container_id(id)
          volume_name = inspect_volume_label(id)
          remove_container_best_effort(id)
          remove_volume_best_effort(volume_name)
          nil
        end

        def create_volume(name)
          docker_api('/volumes/create', 'POST', { Name: name })
          nil
        rescue StandardError => e
          return nil if e.message.to_s.include?('409') || (e.respond_to?(:status) && e.status == 409)

          raise
        end

        def remove_volume(name)
          docker_api("/volumes/#{name}", 'DELETE')
          nil
        rescue StandardError => e
          Support.log_event(@logger, :debug, 'Failed to remove volume', { name:, error: e })
          nil
        end

        def volume_exists?(name)
          docker_api("/volumes/#{name}")
          true
        rescue StandardError
          false
        end

        alias volume_exists volume_exists?

        def verify_egress = Egress.verify_docker_egress(egress_context)
        def commit_template(options) = Templates.commit_template(template_context, options)
        def get_template(template_id) = Templates.get_template(template_context, template_id)
        def list_templates(options = nil) = Templates.list_templates(template_context, options)
        def remove_template(template_id) = Templates.remove_template(template_context, template_id)
        alias delete_template remove_template
        def publish_template(template_id) = Templates.publish_template(template_context, template_id)
        def fetch_template(template_id) = Templates.fetch_template(template_context, template_id)
        def describe(id) = Inspect.describe_container(inspect_context, id)
        def find(query = nil) = Inspect.find_containers(inspect_context, query)
        def list_volumes(options = nil) = Inspect.list_docker_volumes(inspect_context, options)
        def capacity = Capacity.measure_docker_capacity(capacity_context)

        def docker_api(path, method = 'GET', body = nil, timeout_ms: Transport::DEFAULT_TIMEOUT_MS, headers: nil)
          @transport.api(path, method, body, timeout_ms:, headers:)
        end

        def docker_api_raw(path, method = 'GET', body = nil) = @transport.raw(path, method, body)
        def docker_download(path, timeout_ms = nil) = @transport.download(path, timeout_ms)
        def docker_upload(path, archive, timeout_ms = nil) = @transport.upload(path, archive, timeout_ms)
        def docker_exec_upgrade(exec_id, tty: false) = @transport.exec_upgrade(exec_id, tty:)
      end
    end
  end
end
