# frozen_string_literal: true

require_relative '../../interfaces/model_hosting'
require_relative '../../secrets'
require_relative 'runpod_client'

Molecule::Secrets.register_package('@molecule/api-model-hosting-runpod')

module Molecule
  module Providers
    module ModelHosting
      # GPU pool selection and template builders for RunPod Serverless.
      module RunPodSpec
        RUNPOD_GPU_POOLS = [
          { id: 'AMPERE_16', vramGb: 16 }.freeze,
          { id: 'AMPERE_24', vramGb: 24 }.freeze,
          { id: 'ADA_24', vramGb: 24 }.freeze,
          { id: 'AMPERE_48', vramGb: 48 }.freeze,
          { id: 'ADA_48_PRO', vramGb: 48 }.freeze,
          { id: 'AMPERE_80', vramGb: 80 }.freeze,
          { id: 'ADA_80_PRO', vramGb: 80 }.freeze
        ].freeze
        RUNPOD_CAPABILITIES = {
          accelerators: RUNPOD_GPU_POOLS.map { |g| g[:id] }.freeze,
          regions: %w[us eu US CZ FR GB NO RO].freeze,
          scaleToZero: true,
          idleTimeoutRange: [1, 3600].freeze,
          platformAuth: true,
          coldStartHint: 'FlashBoot "reduces cold starts" (no number published); ' \
                         'retry "no workers available" 3× 5–10 s apart'
        }.freeze

        module_function

        def gpu_ids_for(spec)
          accel = spec.fetch(:accelerator)
          raise 'model-hosting (runpod): GPU only here' unless accel[:kind] == 'gpu'
          return accel[:model] if accel[:model] && !accel[:model].empty?

          smallest_pool_ids(accel[:minVramGb])
        end

        def smallest_pool_ids(min_vram)
          fit = RUNPOD_GPU_POOLS.select { |g| g[:vramGb] >= min_vram }
          raise "model-hosting (runpod): no GPU pool with ≥ #{min_vram} GB" if fit.empty?

          smallest = fit.first[:vramGb]
          fit.select { |g| g[:vramGb] == smallest }.map { |g| g[:id] }.join(',')
        end

        def to_template(spec, disk_gb)
          body = {
            name: "#{spec[:name]}-template", imageName: spec[:image], isServerless: true,
            containerDiskInGb: disk_gb, env: template_env(spec), ports: ["#{spec[:port]}/http"]
          }
          body[:dockerStartCmd] = spec[:command] if spec[:command]&.any?
          body
        end

        def template_env(spec)
          base = (spec[:env] || {}).merge(spec[:secretEnv] || {}).transform_keys(&:to_sym)
          base.merge(PORT: spec[:port].to_s, PORT_HEALTH: spec[:port].to_s, HEALTH_CHECK_PATH: spec[:healthPath])
        end

        def endpoint_accelerator(endpoint, spec)
          return spec[:accelerator] if spec&.dig(:accelerator)

          pool = RUNPOD_GPU_POOLS.find { |g| Array(endpoint[:gpuTypeIds]).include?(g[:id]) }
          accel = { kind: 'gpu', minVramGb: pool ? pool[:vramGb] : 16 }
          accel[:model] = pool[:id] if pool
          accel
        end

        def endpoint_scaling(endpoint, spec)
          return spec[:scaling] if spec&.dig(:scaling)

          { minInstances: endpoint[:workersMin] || 0, maxInstances: endpoint[:workersMax] || 1,
            idleTimeoutSeconds: endpoint[:idleTimeout] || 5 }
        end
      end

      # Deployment upsert and health polling helpers for RunPod Serverless.
      module RunPodRollout
        DEFAULT_TIMEOUT_MS = 20 * 60_000

        private

        def to_endpoint(endpoint, spec = nil)
          workers = endpoint[:workers].is_a?(Array) ? endpoint[:workers].length : nil
          result = endpoint_summary(endpoint, spec, workers)
          result[:createdAt] = endpoint[:createdAt] if endpoint[:createdAt]
          result
        end

        def endpoint_summary(endpoint, spec, workers)
          { id: endpoint[:id], name: endpoint[:name], provider: 'runpod', url: url_of(endpoint[:id]),
            status: workers&.zero? ? 'scaled-to-zero' : 'ready',
            region: spec&.dig(:region) || Array(endpoint[:dataCenterIds]).join(','),
            accelerator: endpoint_accelerator(endpoint, spec), scaling: endpoint_scaling(endpoint, spec) }
        end

        def upsert_template(spec)
          template = to_template(spec, @config[:containerDiskGb] || 20)
          existing = @api.list_templates.find { |t| t[:name] == template[:name] }
          return @api.create_template(template).fetch(:id) unless existing

          @api.update_template(existing[:id], template)
          existing[:id]
        end

        def upsert_endpoint(spec, template_id, gpu_ids, opts)
          existing = @api.list_endpoints.find { |e| e[:name] == spec[:name] }
          return update_existing_endpoint(existing[:id], template_id, spec, opts) if existing

          opts[:log]&.call("runpod: creating load-balancing endpoint #{spec[:name]}")
          @api.create_load_balancing_endpoint(create_endpoint_input(spec, template_id, gpu_ids)).fetch(:id)
        end

        def update_existing_endpoint(id, template_id, spec, opts)
          opts[:log]&.call("runpod: updating endpoint #{id}")
          scaling = spec[:scaling]
          @api.update_endpoint(id, { templateId: template_id, workersMin: scaling[:minInstances],
                                     workersMax: scaling[:maxInstances], idleTimeout: scaling[:idleTimeoutSeconds],
                                     scalerType: 'REQUEST_COUNT', scalerValue: scaling[:concurrency] || 1 })
          id
        end

        def create_endpoint_input(spec, template_id, gpu_ids)
          {
            name: spec[:name], templateId: template_id, gpuIds: gpu_ids, locations: locations(spec[:region]),
            workersMin: spec[:scaling][:minInstances], workersMax: spec[:scaling][:maxInstances],
            idleTimeout: spec[:scaling][:idleTimeoutSeconds], scalerType: 'REQUEST_COUNT',
            scalerValue: spec[:scaling][:concurrency] || 1, flashBootType: 'FLASHBOOT'
          }
        end

        def wait_healthy(id, spec, opts)
          deadline = Support.now_ms + (opts[:timeoutMs] || DEFAULT_TIMEOUT_MS)
          interval = [@config.fetch(:pollIntervalMs, 5000), 0].max
          last_error = poll_runpod_health(url_of(id), spec[:healthPath], deadline, interval)
          return ready_endpoint(id, spec, opts) if last_error.nil?

          to_endpoint({ id:, name: spec[:name] }, spec).merge(
            status: 'failed', error: "not healthy before the timeout (#{last_error})"
          )
        end

        def ready_endpoint(id, spec, opts)
          opts[:log]&.call('runpod: ready')
          to_endpoint({ id:, name: spec[:name] }, spec).merge(status: 'ready')
        end

        def poll_runpod_health(url, health_path, deadline, interval)
          last_error = 'no health response'
          while Support.now_ms < deadline
            err = probe_runpod(url, health_path, deadline)
            return nil if err.nil?

            last_error = err
            Support.pause_ms([interval, deadline - Support.now_ms].min)
          end
          last_error
        end

        def probe_runpod(url, health_path, deadline)
          timeout = (deadline - Support.now_ms).ceil.clamp(1, 10_000)
          res = Support.raw_request('GET', "#{url}#{health_path}",
                                    headers: { 'authorization' => "Bearer #{key}" }, timeout:)
          res[:ok] ? nil : "health #{res[:status]}"
        rescue StandardError
          'health request failed'
        end
      end

      # RunPod Serverless load-balancing implementation of ModelHostingProvider.
      class RunPod
        include RunPodSpec
        include RunPodRollout

        attr_reader :name, :capabilities

        def initialize(config = {})
          @config = config
          @name = 'runpod'
          @capabilities = RUNPOD_CAPABILITIES
          @api = RunPodApi::RunPodClient.new(method(:key), config[:restBaseUrl] || RunPodApi::RUNPOD_REST,
                                             config[:graphqlUrl] || RunPodApi::RUNPOD_GRAPHQL)
        end

        def deploy(spec, opts = {})
          Molecule::ModelHosting.assert_deployable(spec, capabilities, name)
          gpu_ids = gpu_ids_for(spec)
          template_id = upsert_template(spec)
          id = upsert_endpoint(spec, template_id, gpu_ids, opts)
          wait_healthy(id, spec, opts)
        end

        def get(id)
          ep = @api.get_endpoint(id)
          ep ? to_endpoint(ep) : nil
        end

        def list = @api.list_endpoints.map { |ep| to_endpoint(ep) }

        def scale(id, scaling)
          body = {
            workersMin: scaling[:minInstances], workersMax: scaling[:maxInstances],
            idleTimeout: scaling[:idleTimeoutSeconds].clamp(1, 3600)
          }
          body[:scalerValue] = scaling[:concurrency] if scaling[:concurrency]
          ep = @api.update_endpoint(id, body)
          raise "model-hosting (runpod): no endpoint #{id}" unless ep

          to_endpoint(ep)
        end

        def remove(id)
          ep = @api.get_endpoint(id)
          return nil unless ep

          @api.update_endpoint(id, { workersMin: 0, workersMax: 0 })
          @api.delete_endpoint(id)
          @api.delete_template(ep[:templateId]) if ep[:templateId]
          nil
        end

        def auth_headers(_id) = { 'authorization' => "Bearer #{key}" }

        private

        def key
          value = @config[:apiKey] || ENV.fetch('RUNPOD_API_KEY', nil)
          return value if value && !value.empty?

          raise Molecule::Secrets.config_not_configured_error('RUNPOD_API_KEY', 'RunPod model hosting')
        end

        def url_of(id)
          (@config[:endpointUrlTemplate] || 'https://{id}.api.runpod.ai').gsub('{id}', id)
        end

        def locations(region)
          return @config[:usLocations] || 'US' if region == 'us'
          return @config[:euLocations] || 'CZ,FR,GB,NO,RO' if region == 'eu'

          region
        end
      end
    end
  end
end
