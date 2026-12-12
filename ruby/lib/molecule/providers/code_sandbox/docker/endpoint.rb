# frozen_string_literal: true

require 'base64'
require 'json'
require_relative 'support'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Endpoint resolution, publish-port validation, and production safety guards.
        module Endpoint
          DEFAULT_IMAGE = 'node:22-slim'
          LABEL_PREFIX = 'molecule-sandbox'
          DEFAULT_SANDBOX_NETWORK = 'molecule-sandbox'
          DEFAULT_DOCKER_TCP_PORT = 2375
          DEFAULT_TEMPLATE_REPOSITORY = 'molecule-sandbox-template'
          EMPTY_REGISTRY_AUTH = Base64.strict_encode64('{}').freeze
          DEFAULT_PUBLISH_PORTS = [4000, 5173].freeze
          DEFAULT_PIDS_LIMIT = 512
          DEFAULT_SOCKET_PATH = '/var/run/docker.sock'
          CONTAINER_ID_SHAPE = /\A[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\z/

          BRIDGE_PROD_ERR = [
            'Sandbox network "bridge" is forbidden in production (via SANDBOX_DOCKER_NETWORK or ',
            'config.network): the shared docker bridge has inter-container communication enabled, ',
            "so one tenant can reach another tenant's sandbox dev-server ports by IP (C1-1). Use ",
            "the isolated default (\"#{DEFAULT_SANDBOX_NETWORK}\") or a dedicated ICC-off network."
          ].join.freeze
          BRIDGE_WARN = 'Sandbox network is the shared docker "bridge" — NO cross-tenant isolation (C1-1). ' \
                        'Use the isolated default network (unset SANDBOX_DOCKER_NETWORK / config.network).'
          PUBLIC_BIND_ERR = 'Publishing sandbox ports on every interface (0.0.0.0/::) while NODE_ENV=production — ' \
                            'refusing. Bind a specific IP the front can reach, or set ' \
                            'MOL_DOCKER_ALLOW_PUBLIC_BINDS=1 to explicitly accept exposing every published port ' \
                            'of every sandbox on this daemon.'
          PUBLIC_BIND_WARN = 'Sandbox ports bind EVERY interface (MOL_DOCKER_ALLOW_PUBLIC_BINDS accepted) — ' \
                             'every published port of every sandbox on this daemon is reachable from every network ' \
                             'it touches. Firewall the host so only the front can dial them.'
          PLAIN_TCP_ERR = 'DOCKER_HOST selects a plain-TCP (unencrypted, unauthenticated) Docker endpoint and ' \
                          'NODE_ENV=production — refusing. Set MOL_DOCKER_ALLOW_PLAIN_TCP=1 to explicitly accept ' \
                          'the risk, or point the provider at a unix socket / TLS-terminating proxy.'
          PLAIN_TCP_WARN = 'DOCKER_HOST selects a PLAIN-TCP Docker endpoint while NODE_ENV=production — ' \
                           'container control traffic (incl. exec payloads) crosses the network unencrypted. ' \
                           'Accepted only because MOL_DOCKER_ALLOW_PLAIN_TCP is set; prefer a unix socket ' \
                           'or a TLS-terminating proxy.'

          module_function

          def parse_docker_host(value)
            raw = value.to_s.strip
            return nil if raw.empty?
            return unix_endpoint(raw) if raw.start_with?('unix://')

            tcp = %r{\A(?:tcp|http)://([^/:]+)(?::(\d+))?}.match(raw)
            return nil unless tcp

            { host: tcp[1], port: tcp[2] ? tcp[2].to_i : DEFAULT_DOCKER_TCP_PORT }
          end

          def unix_endpoint(raw)
            path = raw.delete_prefix('unix://')
            { socketPath: path.empty? ? DEFAULT_SOCKET_PATH : path }
          end

          def resolve_docker_endpoint(config, env: ENV)
            return tcp_config_endpoint(config) unless Support.opt(config, :host, :port).nil?

            sock = Support.opt(config, :socketPath, :socket_path)
            return { endpoint: { socketPath: sock }, fromDockerHostEnv: false } unless sock.nil?

            from_env = parse_docker_host(env['DOCKER_HOST'])
            return { endpoint: from_env, fromDockerHostEnv: true } if from_env

            { endpoint: { socketPath: env['DOCKER_SOCKET_PATH'] || DEFAULT_SOCKET_PATH }, fromDockerHostEnv: false }
          end

          def tcp_config_endpoint(config)
            host = Support.opt(config, :host, default: '127.0.0.1')
            port = Support.opt(config, :port, default: DEFAULT_DOCKER_TCP_PORT)
            { endpoint: { host:, port: }, fromDockerHostEnv: false }
          end

          def resolve_publish_ports(ports = nil)
            return DEFAULT_PUBLISH_PORTS if ports.nil? || ports.empty?

            ports.each { |p| validate_port!(p) }
            ports.uniq
          end

          def validate_port!(port)
            return if port.is_a?(Integer) && port >= 1 && port <= 65_535

            raise "Invalid publish port #{port}: must be an integer in 1-65535"
          end

          def assert_container_id(id)
            return id if id.is_a?(String) && CONTAINER_ID_SHAPE.match?(id)

            raise "Invalid sandbox container id: #{JSON.generate(id)}"
          end
        end

        # Production security guards for plain-TCP endpoints, public port binds, and bridge network.
        module Safety
          module_function

          def resolve_publish_host_ip(config_ip, env:, state:, logger:)
            raw = config_ip.nil? ? (env['DOCKER_PUBLISH_HOST_IP'] || '127.0.0.1') : config_ip
            value = raw.to_s.strip
            validate_bind_ip!(raw, value)
            guard_public_bind!(value, env:, state:, logger:)
            value
          end

          def validate_bind_ip!(raw, value)
            return if Support.valid_ip?(value)

            raise "DOCKER_PUBLISH_HOST_IP/publishHostIp must be an IP address (got #{JSON.generate(raw)}); " \
                  'a hostname would need Docker to resolve it at bind time, when it may answer differently.'
          end

          def guard_public_bind!(value, env:, state:, logger:)
            return unless %w[0.0.0.0 ::].include?(value) && env['NODE_ENV'] == 'production'
            raise Endpoint::PUBLIC_BIND_ERR unless %w[1 true].include?(env['MOL_DOCKER_ALLOW_PUBLIC_BINDS'])
            return if state[:public_bind_warned]

            state[:public_bind_warned] = true
            Support.log_event(logger, :warn, Endpoint::PUBLIC_BIND_WARN)
          end

          def ensure_endpoint_safety!(endpoint:, from_env:, env:, state:, logger:)
            return if state[:checked]
            return state[:checked] = true if !from_env || !endpoint.key?(:host) || env['NODE_ENV'] != 'production'
            raise Endpoint::PLAIN_TCP_ERR unless %w[1 true].include?(env['MOL_DOCKER_ALLOW_PLAIN_TCP'])

            warn_plain_tcp!(state, logger)
            state[:checked] = true
          end

          def warn_plain_tcp!(state, logger)
            return if state[:plain_tcp_warned]

            state[:plain_tcp_warned] = true
            Support.log_event(logger, :warn, Endpoint::PLAIN_TCP_WARN)
          end

          def ensure_sandbox_network!(network:, env:, state:, logger:, request:)
            return if state[:network_ensured]
            return handle_bridge_network!(env:, state:, logger:) if network == 'bridge'

            state[:network_ensured] = true
            create_isolated_network(network:, logger:, request:)
          end

          def handle_bridge_network!(env:, state:, logger:)
            raise Endpoint::BRIDGE_PROD_ERR if env['NODE_ENV'] == 'production'

            Support.log_event(logger, :warn, Endpoint::BRIDGE_WARN)
            state[:network_ensured] = true
          end

          def create_isolated_network(network:, logger:, request:)
            body = { Name: network, Driver: 'bridge', CheckDuplicate: true,
                     Options: { 'com.docker.network.bridge.enable_icc' => 'false' } }
            request.call('/networks/create', 'POST', body)
            Support.log_event(logger, :info, 'Sandbox network ready', { network: })
          rescue StandardError => e
            log_network_error(network, e, logger)
          end

          def log_network_error(network, error, logger)
            msg = error.message.to_s
            if msg.include?('409') || /already exists/i.match?(msg)
              Support.log_event(logger, :debug, 'Sandbox network already exists', { network: })
            else
              Support.log_event(logger, :warn, 'Failed to ensure sandbox network', { network:, error: })
            end
          end
        end
      end
    end
  end
end
