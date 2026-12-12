# frozen_string_literal: true

require_relative '../../interfaces/model_hosting'
require_relative 'cloud_run_client'

Molecule::Secrets.register_package('@molecule/api-model-hosting-cloud-run')

module Molecule
  module Providers
    module ModelHosting
      # Builds Cloud Run v2 Service bodies from Molecule endpoint specs.
      module CloudRunSpec
        CLOUD_RUN_GPU_REGIONS = %w[
          asia-southeast1 asia-south1 europe-west1 europe-west4 us-central1 us-east4
        ].freeze
        MANAGED_LABEL = 'molecule-model-hosting'
        CLOUD_RUN_CAPABILITIES = {
          accelerators: %w[cpu nvidia-l4].freeze,
          regions: (%w[us eu] + CLOUD_RUN_GPU_REGIONS).freeze,
          scaleToZero: true,
          idleTimeoutRange: [0, 86_400].freeze,
          platformAuth: true,
          coldStartHint: 'L4 instances "start in approximately 5 seconds", plus the model load'
        }.freeze

        module_function

        def to_run_service(spec, runtime_service_account = nil)
          gpu = spec.dig(:accelerator, :kind) == 'gpu'
          {
            labels: { 'managed-by': MANAGED_LABEL },
            ingress: 'INGRESS_TRAFFIC_ALL',
            invokerIamDisabled: spec[:access] == 'public',
            template: build_template(spec, gpu, runtime_service_account)
          }
        end

        def build_template(spec, gpu, runtime_service_account)
          scaling = spec.fetch(:scaling)
          template = {
            containers: [build_container(spec, gpu)],
            scaling: { minInstanceCount: scaling[:minInstances], maxInstanceCount: scaling[:maxInstances] }
          }
          template[:maxInstanceRequestConcurrency] = scaling[:concurrency] if scaling[:concurrency]
          add_gpu_selector(template, spec) if gpu
          template[:serviceAccount] = runtime_service_account if runtime_service_account
          template
        end

        def add_gpu_selector(template, spec)
          model = spec.dig(:accelerator, :model)
          template[:nodeSelector] = { accelerator: model && !model.empty? ? model : 'nvidia-l4' }
          template[:gpuZonalRedundancyDisabled] = true
        end

        def build_container(spec, gpu)
          env = env_entries(spec)
          container = { image: spec[:image], ports: [{ containerPort: spec[:port] }] }
          container[:env] = env unless env.empty?
          add_command(container, spec[:command]) if spec[:command]&.any?
          container[:resources] = build_resources(spec, gpu)
          container[:startupProbe] = startup_probe(spec)
          container
        end

        def env_entries(spec)
          ((spec[:env] || {}).to_a + (spec[:secretEnv] || {}).to_a).map { |k, v| { name: k.to_s, value: v } }
        end

        def add_command(container, cmd)
          container[:command] = cmd.take(1)
          container[:args] = cmd.drop(1)
        end

        RESOURCE_DEFAULTS = { true => [4, 4, 16_384, 16_384], false => [2, 1, 4096, 512] }.freeze

        def build_resources(spec, gpu)
          def_cpu, min_cpu, def_mem, min_mem = RESOURCE_DEFAULTS[gpu]
          limits = { cpu: [spec[:cpu] || def_cpu, min_cpu].max.to_s,
                     memory: "#{[spec[:memoryMb] || def_mem, min_mem].max}Mi" }
          limits[:'nvidia.com/gpu'] = '1' if gpu
          { limits:, cpuIdle: !gpu, startupCpuBoost: true }
        end

        def startup_probe(spec)
          { httpGet: { path: spec[:healthPath], port: spec[:port] },
            periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 60 }
        end

        def from_run_service(service) = CloudRunProjection.from_run_service(service)
      end

      # Projects Cloud Run v2 Service payloads into Molecule ModelEndpoint hashes.
      module CloudRunProjection
        module_function

        def from_run_service(service)
          name = service[:name] || ''
          cond = service[:terminalCondition]
          status = service_status(service, cond)
          result = base_endpoint(service, name, status)
          result[:createdAt] = service[:createTime] if service[:createTime]
          result[:error] = 'Cloud Run reported a failed deployment.' if status == 'failed' && cond&.dig(:message)
          result
        end

        def base_endpoint(service, name, status)
          {
            id: name, name: name.split('/').last || name, provider: 'cloud-run',
            url: service[:uri] || '', status:, region: name.split('/')[3] || '',
            accelerator: service_accelerator(service), scaling: service_scaling(service)
          }
        end

        def service_status(service, cond)
          return 'failed' if cond&.dig(:state) == 'CONDITION_FAILED'
          return 'ready' if !service[:reconciling] && cond&.dig(:state) == 'CONDITION_SUCCEEDED'

          'deploying'
        end

        def service_accelerator(service)
          limits = service.dig(:template, :containers, 0, :resources, :limits)
          accel = service.dig(:template, :nodeSelector, :accelerator)
          limits&.[](:'nvidia.com/gpu') && accel ? { kind: 'gpu', minVramGb: 24, model: accel } : { kind: 'cpu' }
        end

        def service_scaling(service)
          tpl = service[:template] || {}
          scaling = {
            minInstances: tpl.dig(:scaling, :minInstanceCount) || 0,
            maxInstances: tpl.dig(:scaling, :maxInstanceCount) || 1,
            idleTimeoutSeconds: 0
          }
          scaling[:concurrency] = tpl[:maxInstanceRequestConcurrency] if tpl[:maxInstanceRequestConcurrency]
          scaling
        end
      end

      # Rollout upsert and readiness polling helpers for Cloud Run services.
      module CloudRunRollout
        DEFAULT_TIMEOUT_MS = 15 * 60_000

        private

        def apply_service(parent, full_name, spec, opts)
          body = to_run_service(spec, @config[:runtimeServiceAccount])
          if @api.get_service(full_name)
            opts[:log]&.call("cloud-run: updating #{full_name}")
            @api.update_service(full_name, body)
          else
            opts[:log]&.call("cloud-run: creating #{full_name}")
            @api.create_service(parent, spec[:name], body)
          end
        end

        def wait_ready(full_name, spec, opts)
          timeout_ms = opts[:timeoutMs] || DEFAULT_TIMEOUT_MS
          deadline = Support.now_ms + timeout_ms
          interval = [@config.fetch(:pollIntervalMs, 5000), 0].max
          last = poll_service(full_name, spec, opts, deadline, interval)
          return last if last && last[:status] != 'deploying'

          (last || from_run_service(name: full_name)).merge(
            status: 'failed', error: "not ready after #{(timeout_ms / 1000.0).round} s"
          )
        end

        def poll_service(full_name, spec, opts, deadline, interval)
          last = nil
          while Support.now_ms < deadline
            service = @api.get_service(full_name)
            if service
              last = from_run_service(service).merge(accelerator: spec[:accelerator])
              return log_terminal(last, opts) if last[:status] != 'deploying'
            end

            Support.pause_ms([interval, deadline - Support.now_ms].min)
          end
          last
        end

        def log_terminal(endpoint, opts)
          opts[:log]&.call("cloud-run: #{endpoint[:status]}")
          endpoint
        end
      end

      # Cloud Run implementation of ModelHostingProvider over Admin API v2.
      class CloudRun
        include CloudRunSpec
        include CloudRunRollout

        attr_reader :name, :capabilities

        def initialize(config = {})
          @config = config
          @name = 'cloud-run'
          @capabilities = CLOUD_RUN_CAPABILITIES
          @tokens = GoogleTokenSource.new(method(:load_key),
                                          config[:tokenUrl] || CloudRunApi::GOOGLE_TOKEN_URL)
          @api = CloudRunClient.new(@tokens, config[:apiBaseUrl] || CloudRunApi::CLOUD_RUN_API)
        end

        def deploy(spec, opts = {})
          Molecule::ModelHosting.assert_deployable(spec, capabilities, name)
          region = resolve_region(spec[:region])
          validate_gpu_region(spec, region)
          parent = "projects/#{project}/locations/#{region}"
          full_name = "#{parent}/services/#{spec[:name]}"
          apply_service(parent, full_name, spec, opts)
          wait_ready(full_name, spec, opts)
        end

        def get(id)
          service = @api.get_service(id)
          service ? from_run_service(service) : nil
        end

        def list
          [resolve_region('us'), resolve_region('eu')].uniq.flat_map do |region|
            services = @api.list_services("projects/#{project}/locations/#{region}")
            services.select { |s| s.dig(:labels, :'managed-by') == MANAGED_LABEL }.map { |s| from_run_service(s) }
          end
        end

        def scale(id, scaling)
          service = @api.get_service(id)
          raise "model-hosting (cloud-run): no endpoint #{id}" unless service

          template = scaled_template(service, scaling)
          @api.update_service(id, service.merge(template:))
          get(id) || from_run_service(service.merge(template:))
        end

        def remove(id)
          @api.delete_service(id)
          nil
        end

        def auth_headers(id)
          service = @api.get_service(id)
          raise "model-hosting (cloud-run): no endpoint #{id}" unless service&.dig(:uri)
          return {} if service[:invokerIamDisabled]

          { 'authorization' => "Bearer #{@tokens.id_token(service[:uri])}" }
        end

        private

        def load_key
          CloudRunApi.parse_service_account_key(@config[:serviceAccountJson] || ENV.fetch('GOOGLE_SERVICE_ACCOUNT_JSON',
                                                                                          nil))
        end

        def project
          value = @config[:projectId] || ENV.fetch('GOOGLE_CLOUD_PROJECT', nil)
          return value if value && !value.empty?

          raise Molecule::Secrets.config_not_configured_error('GOOGLE_CLOUD_PROJECT', 'Cloud Run model hosting')
        end

        def resolve_region(region)
          return @config[:usRegion] || 'us-central1' if region == 'us'
          return @config[:euRegion] || 'europe-west4' if region == 'eu'

          region
        end

        def validate_gpu_region(spec, region)
          return unless spec.dig(:accelerator, :kind) == 'gpu' && !CLOUD_RUN_GPU_REGIONS.include?(region)

          raise "model-hosting (cloud-run): region #{region} has no L4 GPUs — use one of " \
                "#{CLOUD_RUN_GPU_REGIONS.join(', ')}"
        end

        def scaled_template(service, scaling)
          tpl = (service[:template] || {}).merge(
            scaling: { minInstanceCount: scaling[:minInstances], maxInstanceCount: scaling[:maxInstances] }
          )
          tpl[:maxInstanceRequestConcurrency] = scaling[:concurrency] if scaling[:concurrency]
          tpl
        end
      end
    end
  end
end
