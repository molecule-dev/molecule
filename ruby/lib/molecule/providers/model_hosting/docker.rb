# frozen_string_literal: true

require_relative '../../interfaces/model_hosting'
require_relative '../../secrets'
require_relative 'docker_client'
require_relative 'support'

Molecule::Secrets.register_package('@molecule/api-model-hosting-docker')

module Molecule
  module Providers
    module ModelHosting
      # Container spec conversion helpers for the Docker model-hosting bond.
      module DockerSpec
        MANAGED_LABEL = 'molecule-model-hosting'
        CONTAINER_PREFIX = 'molecule-model-'
        DOCKER_CAPABILITIES = {
          accelerators: %w[cpu nvidia].freeze,
          regions: %w[local us eu].freeze,
          scaleToZero: false,
          idleTimeoutRange: [0, 86_400].freeze,
          platformAuth: false,
          coldStartHint: 'no cold start while running; image pull + model load on deploy'
        }.freeze

        module_function

        def split_image(image)
          return { fromImage: image, tag: '' } if image.include?('@')

          slash = image.rindex('/') || -1
          colon = image.rindex(':') || -1
          return { fromImage: image, tag: 'latest' } unless colon > slash

          { fromImage: image[0...colon], tag: image[(colon + 1)..] }
        end

        def to_create_body(spec, bind_address, gpus)
          port_key = :"#{spec[:port]}/tcp"
          body = {
            Image: spec[:image], Env: merged_env(spec), ExposedPorts: { port_key => {} },
            Labels: labels_for(spec), HostConfig: host_config(spec, port_key, bind_address, gpus)
          }
          body[:Cmd] = spec[:command] if spec[:command]&.any?
          body
        end

        def merged_env(spec)
          (spec[:env] || {}).merge(spec[:secretEnv] || {}).map { |k, v| "#{k}=#{v}" }
        end

        def labels_for(spec)
          {
            'managed-by': MANAGED_LABEL,
            'molecule.model-hosting.name': spec[:name],
            'molecule.model-hosting.health-path': spec[:healthPath],
            'molecule.model-hosting.port': spec[:port].to_s
          }
        end

        def host_config(spec, port_key, bind_address, gpus)
          cfg = {
            PortBindings: { port_key => [{ HostIp: bind_address, HostPort: '' }] },
            RestartPolicy: { Name: 'unless-stopped' }
          }
          cfg[:NanoCpus] = (spec[:cpu] * 1_000_000_000).round if spec[:cpu]
          cfg[:Memory] = spec[:memoryMb] * 1024 * 1024 if spec[:memoryMb]
          if spec.dig(:accelerator, :kind) == 'gpu'
            cfg[:DeviceRequests] = [{ Driver: 'nvidia', Count: gpus, Capabilities: [%w[gpu]] }]
          end
          cfg
        end

        def container_status(container)
          state = container[:State] || {}
          return 'ready' if state[:Status] == 'running'
          return 'scaled-to-zero' if state[:Status] == 'exited' && state[:Error].to_s.empty?
          return 'deploying' if %w[created restarting].include?(state[:Status])

          'failed'
        end

        def pull_error(pulled)
          pulled.to_s.split("\n").filter_map { |line| parse_pull_error(line) }.first
        end

        def parse_pull_error(line)
          parsed = JSON.parse(line)
          parsed['error'] if parsed.is_a?(Hash) && parsed['error'] && !parsed['error'].empty?
        rescue JSON::ParserError
          nil
        end
      end

      # Projects inspected Docker containers into Molecule ModelEndpoint hashes.
      module DockerProjection
        private

        def to_endpoint(container, spec = nil)
          labels = container.dig(:Config, :Labels) || {}
          status = container_status(container)
          ep = base_endpoint(container, labels, spec, status)
          ep[:createdAt] = container[:Created] if container[:Created]
          err = container.dig(:State, :Error)
          ep[:error] = err if status == 'failed' && err && !err.empty?
          ep
        end

        def base_endpoint(container, labels, spec, status)
          {
            id: container_id(container),
            name: labels[:'molecule.model-hosting.name'] || spec&.dig(:name) || '',
            provider: 'docker', url: container_url(container, labels, spec), status:,
            region: spec&.dig(:region) || 'local',
            accelerator: container_accelerator(container, spec),
            scaling: spec&.dig(:scaling) || default_scaling(status)
          }
        end

        def container_id(container)
          raw = container[:Name].to_s.sub(%r{\A/}, '')
          raw.empty? ? container[:Id] : raw
        end

        def container_url(container, labels, spec)
          port = spec ? spec[:port] : labels[:'molecule.model-hosting.port'].to_i
          bindings = container.dig(:NetworkSettings, :Ports, :"#{port}/tcp")
          host_port = bindings&.find { |b| b[:HostPort] }&.dig(:HostPort)
          host_port ? "http://#{host}:#{host_port}" : ''
        end

        def container_accelerator(container, spec)
          return spec[:accelerator] if spec&.dig(:accelerator)

          Array(container.dig(:HostConfig, :DeviceRequests)).any? ? { kind: 'gpu', minVramGb: 1 } : { kind: 'cpu' }
        end

        def default_scaling(status)
          { minInstances: status == 'ready' ? 1 : 0, maxInstances: 1, idleTimeoutSeconds: 0 }
        end
      end

      # Self-hosted Docker implementation of ModelHostingProvider.
      class Docker
        include DockerSpec
        include DockerProjection

        DEFAULT_TIMEOUT_MS = 15 * 60_000
        attr_reader :name, :capabilities

        def initialize(config = {})
          @config = config
          @name = 'docker'
          @capabilities = DOCKER_CAPABILITIES
          @transport = config[:transport] || DockerApi.socket_transport(
            config[:socketPath] || ENV.fetch('DOCKER_SOCKET', '/var/run/docker.sock'),
            config[:apiVersion] || 'v1.47'
          )
        end

        def deploy(spec, opts = {})
          Molecule::ModelHosting.assert_deployable(spec, capabilities, name)
          container_name = "#{CONTAINER_PREFIX}#{spec[:name]}"
          pull_image(spec[:image], opts)
          replace_container(container_name, spec, opts)
          wait_healthy(container_name, spec, opts)
        end

        def get(id)
          container = DockerApi.docker_call(@transport, 'GET', "/containers/#{id}/json")
          container ? to_endpoint(container) : nil
        end

        def list
          filters = Support.encode_component(JSON.generate(label: ["managed-by=#{MANAGED_LABEL}"]))
          rows = DockerApi.docker_call(@transport, 'GET', "/containers/json?all=true&filters=#{filters}") || []
          rows.filter_map do |row|
            cname = row.dig(:Names, 0)&.sub(%r{\A/}, '')
            get(cname) if cname && !cname.empty?
          end
        end

        def scale(id, scaling)
          action = scaling[:minInstances].positive? ? 'start' : 'stop'
          DockerApi.docker_call(@transport, 'POST', "/containers/#{id}/#{action}")
          get(id) || raise("model-hosting (docker): no endpoint #{id}")
        end

        def remove(id)
          DockerApi.docker_call(@transport, 'DELETE', "/containers/#{id}?force=true")
          nil
        end

        def auth_headers(_id) = {}

        private

        def host = @config[:publicHost] || ENV.fetch('MODEL_HOST_PUBLIC_HOST', 'localhost')

        def pull_image(image, opts)
          parts = split_image(image)
          opts[:log]&.call("docker: pulling #{image}")
          query = "fromImage=#{Support.encode_component(parts[:fromImage])}"
          query += "&tag=#{Support.encode_component(parts[:tag])}" unless parts[:tag].empty?
          pulled = DockerApi.docker_call(@transport, 'POST', "/images/create?#{query}", nil, format: :text)
          err = pull_error(pulled)
          raise DockerApi::DockerApiError.new("Docker pull of #{image} failed: #{err}", 500) if err
        end

        def replace_container(container_name, spec, opts)
          DockerApi.docker_call(@transport, 'DELETE', "/containers/#{container_name}?force=true")
          gpus = @config[:gpus] == 'all' ? -1 : (@config[:gpus] || 1)
          body = to_create_body(spec, @config[:bindAddress] || '127.0.0.1', gpus)
          DockerApi.docker_call(@transport, 'POST',
                                "/containers/create?name=#{Support.encode_component(container_name)}", body)
          DockerApi.docker_call(@transport, 'POST', "/containers/#{container_name}/start")
          opts[:log]&.call("docker: started #{container_name}")
        end

        def wait_healthy(container_name, spec, opts)
          deadline = Support.now_ms + (opts[:timeoutMs] || DEFAULT_TIMEOUT_MS)
          interval = @config.fetch(:pollIntervalMs, 2000)
          loop do
            endpoint = probe_once(container_name, spec)
            return endpoint if endpoint[:status] == 'failed' || healthy_endpoint?(endpoint, spec)
            return timeout_endpoint(endpoint) if Support.now_ms >= deadline

            Support.pause_ms(interval)
          end
        end

        def timeout_endpoint(endpoint)
          endpoint.merge(status: 'failed', error: 'not healthy before the timeout')
        end

        def probe_once(container_name, spec)
          container = DockerApi.docker_call(@transport, 'GET', "/containers/#{container_name}/json")
          return to_endpoint(container, spec) if container

          to_endpoint({ Id: container_name, Name: container_name }, spec).merge(status: 'failed',
                                                                                error: 'container vanished')
        end

        def healthy_endpoint?(endpoint, spec)
          !endpoint[:url].empty? && Support.http_ok?("#{endpoint[:url]}#{spec[:healthPath]}")
        end
      end
    end
  end
end
