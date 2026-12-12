# frozen_string_literal: true

require_relative '../../interfaces/model_hosting'
require_relative '../../secrets'
require_relative 'koyeb_client'

Molecule::Secrets.register_package('@molecule/api-model-hosting-koyeb')

module Molecule
  module Providers
    module ModelHosting
      # Spec-to-definition mapping and status projection for Koyeb model hosting.
      module KoyebSpec
        KOYEB_GPUS = [
          { id: 'gpu-nvidia-l4', vramGb: 24 }.freeze,
          { id: 'gpu-nvidia-a100', vramGb: 80 }.freeze,
          { id: 'gpu-nvidia-h100', vramGb: 80 }.freeze,
          { id: 'gpu-nvidia-h200', vramGb: 141 }.freeze
        ].freeze
        KOYEB_CAPABILITIES = {
          accelerators: (['cpu'] + KOYEB_GPUS.map { |g| g[:id] }).freeze,
          regions: %w[us eu was fra par sin tyo aws-us-east-1].freeze,
          scaleToZero: true,
          idleTimeoutRange: [300, 43_200].freeze,
          platformAuth: false,
          coldStartHint: 'deep sleep "typically takes 1 to 5 seconds" to wake, plus the model load'
        }.freeze
        STATUS_MAP = {
          'HEALTHY' => 'ready', 'PAUSED' => 'scaled-to-zero', 'UNHEALTHY' => 'failed',
          'DELETING' => 'removed', 'DELETED' => 'removed'
        }.freeze

        module_function

        def instance_type_for(spec, cpu_type)
          accel = spec.fetch(:accelerator)
          return cpu_type if accel[:kind] == 'cpu'
          return accel[:model] if accel[:model] && !accel[:model].empty?

          fit = KOYEB_GPUS.find { |g| g[:vramGb] >= accel[:minVramGb] }
          raise "model-hosting (koyeb): no GPU with ≥ #{accel[:minVramGb]} GB" unless fit

          fit[:id]
        end

        def to_definition(spec, region, cpu_type)
          {
            name: spec[:name], type: 'WEB', docker: docker_block(spec), env: env_block(spec),
            ports: [{ port: spec[:port], protocol: 'http' }],
            routes: [{ port: spec[:port], path: '/' }], regions: [region],
            instance_types: [{ type: instance_type_for(spec, cpu_type) }],
            scalings: [scaling_entry(spec.fetch(:scaling))],
            health_checks: [{ grace_period: 300, http: { port: spec[:port], path: spec[:healthPath] } }]
          }
        end

        def docker_block(spec)
          block = { image: spec[:image] }
          if spec[:command]&.any?
            block[:entrypoint] = spec[:command].take(1)
            block[:args] = spec[:command].drop(1)
          end
          block
        end

        def env_block(spec)
          (spec[:env] || {}).merge(spec[:secretEnv] || {}).map { |k, v| { key: k.to_s, value: v } }
        end

        def scaling_entry(scaling)
          targets = scaling_targets(scaling)
          entry = { min: scaling[:minInstances], max: scaling[:maxInstances] }
          entry[:targets] = targets unless targets.empty?
          entry
        end

        def scaling_targets(scaling)
          targets = []
          targets << { sleep_idle_delay: { value: scaling[:idleTimeoutSeconds] } } if scaling[:minInstances].zero?
          targets << { concurrent_requests: { value: scaling[:concurrency] } } if scaling[:concurrency]
          targets
        end

        def status_of(status) = STATUS_MAP.fetch(status, 'deploying')

        def inferred_accelerator(definition)
          type = definition&.dig(:instance_types, 0, :type).to_s
          gpu = KOYEB_GPUS.find { |g| g[:id] == type }
          gpu ? { kind: 'gpu', minVramGb: gpu[:vramGb], model: gpu[:id] } : { kind: 'cpu' }
        end

        def inferred_scaling(definition)
          entry = (definition || {}).dig(:scalings, 0) || {}
          { minInstances: entry[:min] || 0, maxInstances: entry[:max] || 1,
            idleTimeoutSeconds: sleep_idle_seconds(entry) }
        end

        def sleep_idle_seconds(entry)
          delay = Array(entry[:targets]).find { |t| t[:sleep_idle_delay] }
          delay&.dig(:sleep_idle_delay, :value) || 300
        end

        def build_endpoint(service, details)
          status = status_of(service[:status])
          ep = { id: service[:id], name: service[:name], provider: 'koyeb', status:, **details }
          ep[:createdAt] = service[:created_at] if service[:created_at]
          if status == 'failed' && Array(service[:messages]).any?
            ep[:error] = 'Koyeb reported an unhealthy model service.'
          end
          ep
        end
      end

      # Koyeb implementation of ModelHostingProvider: one Koyeb app per endpoint.
      class Koyeb
        include KoyebSpec

        DEFAULT_TIMEOUT_MS = 15 * 60_000
        attr_reader :name, :capabilities

        def initialize(config = {})
          @config = config
          @name = 'koyeb'
          @capabilities = KOYEB_CAPABILITIES
          @api = KoyebApi::KoyebClient.new(method(:token), config[:apiBaseUrl] || KoyebApi::KOYEB_API)
        end

        def deploy(spec, opts = {})
          Molecule::ModelHosting.assert_deployable(spec, capabilities, name)
          region = resolve_region(spec[:region])
          definition = to_definition(spec, region, @config[:cpuInstanceType] || 'large')
          service = upsert_service(spec[:name], region, definition, opts)
          wait_healthy(service, region, spec, opts)
        end

        def get(id)
          service = @api.get_service(id)
          service ? to_endpoint(service, '') : nil
        end

        def list
          @api.list_services.filter_map do |service|
            app = @api.get_app(service[:app_id])
            to_endpoint(service, '', nil, app) if app && app[:name] == service[:name]
          end
        end

        def scale(id, scaling)
          service = @api.get_service(id)
          definition = service&.dig(:latest_deployment_id) ? @api.get_definition(service[:latest_deployment_id]) : nil
          raise "model-hosting (koyeb): no endpoint #{id}" unless service && definition

          updated = @api.update_service(id, definition.merge(scalings: [scaling_entry(scaling)]))
          to_endpoint(updated, definition.dig(:regions, 0) || '')
        end

        def remove(id)
          service = @api.get_service(id)
          @api.delete_app(service[:app_id]) if service
          nil
        end

        def auth_headers(_id) = {}

        private

        def token
          value = @config[:apiToken] || ENV.fetch('KOYEB_API_TOKEN', nil)
          return value if value && !value.empty?

          raise Molecule::Secrets.config_not_configured_error('KOYEB_API_TOKEN', 'Koyeb model hosting')
        end

        def resolve_region(region)
          return @config[:usRegion] || 'was' if region == 'us'
          return @config[:euRegion] || 'fra' if region == 'eu'

          region
        end

        def upsert_service(endpoint_name, region, definition, opts)
          app = @api.find_app(endpoint_name) || @api.create_app(endpoint_name)
          existing = @api.find_service(app[:id], endpoint_name)
          opts[:log]&.call("koyeb: #{existing ? 'updating' : 'creating'} #{endpoint_name} in #{region}")
          existing ? @api.update_service(existing[:id], definition) : @api.create_service(app[:id], definition)
        end

        def wait_healthy(service, region, spec, opts)
          deadline = Support.now_ms + (opts[:timeoutMs] || DEFAULT_TIMEOUT_MS)
          interval = @config.fetch(:pollIntervalMs, 5000)
          loop do
            current = @api.get_service(service[:id]) || service
            return finish_deploy(current, region, spec, opts) if done_polling?(current, deadline)

            Support.pause_ms(interval)
          end
        end

        def done_polling?(service, deadline)
          %w[ready failed].include?(status_of(service[:status])) || Support.now_ms >= deadline
        end

        def finish_deploy(service, region, spec, opts)
          ep = to_endpoint(service, region, spec)
          opts[:log]&.call("koyeb: #{ep[:status]}#{" — #{ep[:error]}" if ep[:error]}")
          return ep.merge(status: 'failed', error: 'not healthy before the timeout') if ep[:status] == 'deploying'

          ep
        end

        def to_endpoint(service, region, spec = nil, known_app = nil)
          app = known_app || @api.get_app(service[:app_id])
          domain = Array(app&.dig(:domains)).find { |d| d[:name] && !d[:name].empty? }&.dig(:name)
          details = endpoint_details(service, region, spec)
          build_endpoint(service, details.merge(url: domain ? "https://#{domain}" : ''))
        end

        def endpoint_details(service, region, spec)
          spec ||= {}
          return { region:, accelerator: spec[:accelerator], scaling: spec[:scaling] } if explicit_spec?(spec)

          inferred_endpoint_details(service, region, spec)
        end

        def explicit_spec?(spec) = spec[:accelerator] && spec[:scaling]

        def inferred_endpoint_details(service, region, spec)
          dep_id = service[:latest_deployment_id]
          definition = dep_id ? @api.get_definition(dep_id) : nil
          {
            region: definition&.dig(:regions, 0) || region,
            accelerator: spec[:accelerator] || inferred_accelerator(definition),
            scaling: spec[:scaling] || inferred_scaling(definition)
          }
        end
      end
    end
  end
end
