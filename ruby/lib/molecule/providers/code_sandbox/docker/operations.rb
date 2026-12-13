# frozen_string_literal: true

require 'json'
require_relative 'capacity'
require_relative 'create_builder'
require_relative 'egress'
require_relative 'endpoint'
require_relative 'inspect'
require_relative 'retry'
require_relative 'sandbox'
require_relative 'sandbox_files'
require_relative 'support'
require_relative 'templates'
require_relative 'transport'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Capability context builders and config/env resolution for Docker provider.
        module Contexts
          def archive_context
            {
              download: ->(path, timeout_ms = nil) { docker_download(path, timeout_ms) },
              upload: ->(path, archive, timeout_ms = nil) { docker_upload(path, archive, timeout_ms) }
            }
          end

          def hibernate_context
            {
              request: api_callable, checkpoints: @checkpoints,
              warn: ->(msg, meta = nil) { Support.log_event(@logger, :warn, msg, meta) },
              info: ->(msg, meta = nil) { Support.log_event(@logger, :info, msg, meta) }
            }
          end

          def inspect_context
            {
              request: api_callable, labelPrefix: @label_prefix, advertisedHost: @endpoint[:host],
              warn: ->(msg, meta = nil) { Support.log_event(@logger, :warn, msg, meta) },
              debug: ->(msg, meta = nil) { Support.log_event(@logger, :debug, msg, meta) }
            }
          end

          def template_context
            {
              request: api_callable, **archive_context, baseImage: @base_image, labelPrefix: @label_prefix,
              repository: resolve_template_repository, registry: resolve_template_registry,
              registryAuth: resolve_template_registry_auth,
              warn: ->(msg, meta = nil) { Support.log_event(@logger, :warn, msg, meta) },
              debug: ->(msg, meta = nil) { Support.log_event(@logger, :debug, msg, meta) }
            }
          end

          def capacity_context
            {
              request: api_callable, daemonIsLocal: @endpoint.key?(:socketPath),
              statfs: resolve_statfs_reader, availableMemoryBytes: resolve_memory_reader,
              warn: ->(msg, meta = nil) { Support.log_event(@logger, :warn, msg, meta) }
            }
          end

          def egress_context
            {
              request: api_callable, network: resolve_network, baseImage: @base_image,
              labelPrefix: @label_prefix, env: @env, sleeper: @sleeper, random: @random,
              warn: ->(msg, meta = nil) { Support.log_event(@logger, :warn, msg, meta) }
            }
          end

          private

          def api_callable
            lambda do |path, method = 'GET', body = nil, timeout_ms = nil, headers = nil|
              docker_api(path, method, body, timeout_ms: timeout_ms || Transport::DEFAULT_TIMEOUT_MS, headers:)
            end
          end

          def resolve_template_repository
            @config_template_repository || @env['SANDBOX_TEMPLATE_REPOSITORY'] || Endpoint::DEFAULT_TEMPLATE_REPOSITORY
          end

          def resolve_template_registry
            @config_template_registry || @env['SANDBOX_TEMPLATE_REGISTRY'] || ''
          end

          def resolve_template_registry_auth
            @config_template_registry_auth || @env['SANDBOX_TEMPLATE_REGISTRY_AUTH'] || Endpoint::EMPTY_REGISTRY_AUTH
          end

          def resolve_statfs_reader
            return @statfs if @statfs
            return @fs[:statfs] if @fs.is_a?(Hash) && @fs[:statfs]
            return ->(path) { @fs.statfs(path) } if @fs.respond_to?(:statfs)

            ->(path) { Capacity.default_statfs(path) }
          end

          def resolve_memory_reader
            return @available_memory_bytes if @available_memory_bytes

            -> { Capacity.default_available_memory_bytes(filesystem: @fs) }
          end

          def resolve_network
            @config_network || @env['SANDBOX_DOCKER_NETWORK'] || Endpoint::DEFAULT_SANDBOX_NETWORK
          end

          def resolve_publish_host_ip
            Safety.resolve_publish_host_ip(@config_publish_host_ip, env: @env, state: @guard_state, logger: @logger)
          end
        end

        # Config assignment and transport wiring for Docker provider initialization.
        module Initialization
          private

          def assign_config_fields(cfg)
            @base_image = Support.opt(cfg, :baseImage, :base_image, default: Endpoint::DEFAULT_IMAGE)
            @label_prefix = Support.opt(cfg, :labelPrefix, :label_prefix, default: Endpoint::LABEL_PREFIX)
            @preview_url_template = Support.opt(cfg, :previewUrlTemplate, :preview_url_template,
                                                default: 'http://localhost:{port}')
            @default_cpu = Support.opt(cfg, :defaultCpu, :default_cpu, default: 1)
            @default_memory_mb = Support.opt(cfg, :defaultMemoryMB, :default_memory_mb, default: 1024)
            assign_optional_config_fields(cfg)
          end

          def assign_optional_config_fields(cfg)
            @config_network = cfg[:network]
            @config_publish_host_ip = Support.opt(cfg, :publishHostIp, :publish_host_ip)
            @config_template_repository = Support.opt(cfg, :templateRepository, :template_repository)
            @config_template_registry = Support.opt(cfg, :templateRegistry, :template_registry)
            @config_template_registry_auth = Support.opt(cfg, :templateRegistryAuth, :template_registry_auth)
          end

          def init_runtime_state(cfg)
            resolved = Endpoint.resolve_docker_endpoint(cfg, env: @env)
            @endpoint = resolved[:endpoint]
            @checkpoints = { supported: true }
            @guard_state = { network_ensured: false, public_bind_warned: false }
            @fs = cfg[:fs]
            @statfs = cfg[:statfs]
            @available_memory_bytes = Support.opt(cfg, :availableMemoryBytes, :available_memory_bytes)
            @transport = Transport.new(endpoint: @endpoint, from_env: resolved[:fromDockerHostEnv],
                                       env: @env, logger: @logger, hooks: extract_transport_hooks(cfg))
          end

          def extract_transport_hooks(cfg)
            {
              transport: cfg[:transport], request: cfg[:request],
              raw_request: Support.opt(cfg, :rawRequest, :raw_request),
              download: cfg[:download], upload: cfg[:upload],
              exec_upgrade: Support.opt(cfg, :execUpgrade, :exec_upgrade)
            }
          end
        end

        # Internal container lifecycle and lookup helpers for Docker provider.
        module Operations
          include Initialization

          CREATE_TIMEOUT_MS = 120_000

          private

          def ensure_sandbox_network
            Safety.ensure_sandbox_network!(network: resolve_network, env: @env, state: @guard_state,
                                           logger: @logger, request: api_callable)
          end

          def build_create_payload(config)
            resources = Support.fetch_key(config, :resources)
            ports = Endpoint.resolve_publish_ports(Support.opt(config, :publishPorts, :publish_ports))
            opts = {
              image: resolve_create_image(config), label_prefix: @label_prefix,
              cpu: Support.opt(resources, :cpu, default: @default_cpu),
              memory_mb: Support.opt(resources, :memoryMB, :memory_mb, default: @default_memory_mb),
              publish_ports: ports, publish_ip: resolve_publish_host_ip, network: resolve_network
            }
            CreateBuilder.build_body(config, opts)
          end

          def resolve_create_image(config)
            template_id = Support.opt(config, :templateId, :template_id)
            return Support.fetch_key(config, :image) || @base_image unless template_id && !template_id.empty?

            template = Templates.get_template(template_context, template_id)
            return template[:ref] if template

            raise Molecule::I18n.t(
              'codeSandbox.docker.error.templateMissing', { templateId: template_id },
              default: 'Cannot create a sandbox from template "{{templateId}}": it does not exist. ' \
                       'Commit it first, or fetch it from the shared template store.'
            )
          end

          def create_container_with_retry(config, body)
            vol = Support.opt(config, :volumeName, :volume_name)
            on_retry = vol ? -> { adopt_by_volume(vol) } : nil
            Retry.with_transient_retry(label: 'containers/create', log: @logger, sleeper: @sleeper, on_retry:) do
              docker_api('/containers/create', 'POST', body, timeout_ms: CREATE_TIMEOUT_MS)
            end
          end

          def adopt_by_volume(volume_name)
            id = find_container_id_by_label("#{@label_prefix}.volumeName", volume_name)
            id ? { Id: id } : nil
          end

          def find_container_id_by_label(key, value)
            filters = Support.encode_component(JSON.generate({ label: ["#{key}=#{value}"] }))
            containers = docker_api("/containers/json?all=true&filters=#{filters}")
            first = containers.is_a?(Array) ? containers.first : nil
            first ? Support.fetch_key(first, :Id) : nil
          end

          def build_sandbox(container_id, project_id, initial_status = 'stopped')
            Endpoint.assert_container_id(container_id)
            Sandbox.new(provider: self, container_id:, project_id:, initial_status:)
          end

          def valid_container_id?(id)
            Endpoint.assert_container_id(id)
            true
          rescue StandardError => e
            Support.log_event(@logger, :debug, 'Cannot get sandbox container with an invalid id', { id:, error: e })
            false
          end

          def fetch_sandbox_by_id(id)
            info = docker_api("/containers/#{id}/json")
            info_id = info.is_a?(Hash) ? Support.fetch_key(info, :Id) : nil
            raise "Invalid Docker inspect response for sandbox #{id}" unless info_id.is_a?(String) && !info_id.empty?

            labels = Support.dig_field(info, :Config, :Labels)
            project_id = Support.fetch_key(labels, "#{@label_prefix}.projectId") || ''
            status = Support.dig_field(info, :State, :Running) ? 'running' : 'stopped'
            build_sandbox(info_id, project_id, status)
          end

          def sandbox_from_list_entry(entry)
            labels = Support.fetch_key(entry, :Labels) || {}
            project_id = Support.fetch_key(labels, "#{@label_prefix}.projectId") || ''
            status = Support.fetch_key(entry, :State) == 'running' ? 'running' : 'stopped'
            build_sandbox(Support.fetch_key(entry, :Id), project_id, status)
          end

          def inspect_volume_label(id)
            info = docker_api("/containers/#{id}/json")
            Support.fetch_key(Support.dig_field(info, :Config, :Labels), "#{@label_prefix}.volumeName")
          rescue StandardError
            nil
          end

          def remove_container_best_effort(id)
            docker_api("/containers/#{id}?force=true", 'DELETE')
          rescue StandardError => e
            Support.log_event(@logger, :debug, 'Failed to destroy sandbox container (may already be removed)',
                              { id:, error: e })
          end

          def remove_volume_best_effort(volume_name)
            return unless volume_name && !volume_name.empty?

            docker_api("/volumes/#{volume_name}", 'DELETE')
            Support.log_event(@logger, :debug, 'Removed sandbox volume', { volumeName: volume_name })
          rescue StandardError => e
            Support.log_event(@logger, :debug, 'Failed to remove sandbox volume (may already be removed)',
                              { volumeName: volume_name, error: e })
          end
        end
      end
    end
  end
end
