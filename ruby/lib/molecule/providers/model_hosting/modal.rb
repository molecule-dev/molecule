# frozen_string_literal: true

require 'fileutils'
require 'tmpdir'
require_relative '../../interfaces/model_hosting'
require_relative '../../secrets'
require_relative 'modal_source'
require_relative 'modal_client'
require_relative 'support'

Molecule::Secrets.register_package('@molecule/api-model-hosting-modal')

module Molecule
  module Providers
    module ModelHosting
      # Dated Modal list pricing and row projection helpers.
      module ModalPricing
        MODAL_CAPABILITIES = {
          accelerators: (['cpu'] + ModalSource::MODAL_GPUS.map { |g| g[:id] }).freeze,
          regions: %w[us eu].freeze,
          scaleToZero: true,
          idleTimeoutRange: [2, 1200].freeze,
          platformAuth: true,
          coldStartHint: '"Containers boot in about one second", plus the model load'
        }.freeze
        MODAL_PRICES = {
          gpusPerSecond: { 'T4' => 0.000164, 'L4' => 0.000222 }.freeze,
          cpuPerCoreSecond: 0.0000131,
          memoryPerGiBSecond: 0.00000222 / 3600.0
        }.freeze
        PRICE_SRC = 'modal.com/pricing, verified 2026-09-30'

        module_function

        def region_multiplier(region) = %w[us eu].include?(region) ? 1.15 : 1.75

        def from_app_row(row, cfg)
          name = row[:description].to_s
          return nil if name.empty? || row[:state] != 'deployed'

          ep = {
            id: name, name:, provider: 'modal', url: ModalApi.endpoint_url(cfg, name),
            status: 'ready', region: '', accelerator: { kind: 'cpu' },
            scaling: { minInstances: 0, maxInstances: 1, idleTimeoutSeconds: 60 }
          }
          ep[:createdAt] = row[:created_at] if row[:created_at]
          ep
        end

        def estimate(spec, load)
          basis = []
          per_second = compute_rate(spec, basis) + memory_rate(spec, basis)
          per_second = apply_region(spec[:region], per_second, basis)
          monthly = monthly_cost(spec, load, per_second)
          { currency: 'USD', monthly: monthly.round(2), basis: }
        end

        def compute_rate(spec, basis)
          return gpu_rate(spec, basis) if spec.dig(:accelerator, :kind) == 'gpu'

          cores = spec[:cpu] || 2
          basis << basis_item("#{cores} CPU core(s)", MODAL_PRICES[:cpuPerCoreSecond], 'USD/core-second')
          cores * MODAL_PRICES[:cpuPerCoreSecond]
        end

        def gpu_rate(spec, basis)
          gpu = spec.dig(:accelerator, :model) || ModalSource.gpu_for(spec) || ''
          price = MODAL_PRICES[:gpusPerSecond][gpu]
          unless price
            raise "model-hosting (modal): no verified list price for GPU \"#{gpu}\" — " \
                  'price it on modal.com/pricing before estimating'
          end

          basis << basis_item("GPU #{gpu}", price, 'USD/second')
          price
        end

        def memory_rate(spec, basis)
          gib = (spec[:memoryMb] || 4096) / 1024.0
          label_gib = gib == gib.to_i ? gib.to_i : gib
          basis << basis_item("#{label_gib} GiB memory", MODAL_PRICES[:memoryPerGiBSecond], 'USD/GiB-second')
          gib * MODAL_PRICES[:memoryPerGiBSecond]
        end

        def apply_region(region, per_second, basis)
          mult = region_multiplier(region)
          return per_second if mult == 1

          src = "#{PRICE_SRC} (\"Region selection 1.15 - 1.75x base prices\"; " \
                '1.15 for us/eu, otherwise the quoted upper bound)'
          basis << { item: "region multiplier (#{region})", unitPrice: mult, unit: 'x', source: src,
                     verifiedAt: '2026-09-30' }
          per_second * mult
        end

        def monthly_cost(spec, load, per_second)
          return per_second * 86_400 * 30 if spec.dig(:scaling, :minInstances) >= 1

          (load[:busyMsPerRequest] / 1000.0) * load[:requestsPerDay] * 30 * per_second
        end

        def basis_item(item, unit_price, unit)
          { item:, unitPrice: unit_price, unit:, source: PRICE_SRC, verifiedAt: '2026-09-30' }
        end
      end

      # Health probing and validation helpers shared by Modal deployments.
      module ModalHealth
        DEFAULT_TIMEOUT_MS = 15 * 60_000
        PROXY_CAPABILITY = 'Modal model hosting (proxy auth — a private endpoint refuses calls without it)'

        private

        def wait_healthy(spec, url, opts)
          timeout_ms = opts[:timeoutMs] || DEFAULT_TIMEOUT_MS
          deadline = Support.now_ms + timeout_ms
          interval = [resolved[:pollIntervalMs], 1].max
          headers = spec[:access] == 'private' ? auth_headers(spec[:name]) : {}
          ok = poll_health?(spec, url, headers, { deadline:, interval:, opts: })
          return endpoint_record(spec, url, 'ready') if ok

          endpoint_record(spec, url, 'failed', "health path not ready after #{(timeout_ms / 1000.0).round} s")
        end

        def poll_health?(spec, url, headers, timing)
          deadline, interval, opts = timing.values_at(:deadline, :interval, :opts)
          while Support.now_ms < deadline
            return true if probe_modal_health?(spec, url, headers, deadline, opts)
            break if Support.now_ms + interval >= deadline

            Support.pause_ms(interval)
          end
          false
        end

        def probe_modal_health?(spec, url, headers, deadline, opts)
          timeout = (deadline - Support.now_ms).ceil.clamp(1, 10_000)
          res = Support.raw_request('GET', "#{url}#{spec[:healthPath]}", headers:, timeout:)
          opts[:log]&.call(res[:ok] ? "modal: #{spec[:name]} healthy" : "modal: health #{res[:status]}, retrying")
          res[:ok]
        rescue StandardError
          opts[:log]&.call('modal: health probe failed, retrying')
          false
        end

        def endpoint_record(spec, url, status, error = nil)
          ep = { id: spec[:name], name: spec[:name], provider: name, url:, status:,
                 region: spec[:region], accelerator: spec[:accelerator], scaling: spec[:scaling] }
          ep[:error] = error if error
          ep
        end

        def validate_scale(scaling)
          if scaling.key?(:concurrency) && !scaling[:concurrency].nil?
            raise 'model-hosting (modal): per-instance concurrency is set at deploy time ' \
                  '(@modal.concurrent) — deploy the endpoint again to change it'
          end

          return if valid_bounds?(scaling)

          raise 'model-hosting (modal): invalid autoscaler bounds'
        end

        def valid_bounds?(scaling)
          vals = [scaling[:minInstances], scaling[:maxInstances], scaling[:idleTimeoutSeconds]]
          return false unless vals.all? { |v| v.is_a?(Numeric) && v.finite? }

          min, max, idle = vals
          min >= 0 && max >= 1 && min <= max && idle.between?(2, 1200)
        end

        def proxy_error
          Molecule::Secrets.config_not_configured_error('MODAL_PROXY_TOKEN_ID / MODAL_PROXY_TOKEN_SECRET',
                                                        PROXY_CAPABILITY)
        end

        def proxy_configured?(cfg)
          !cfg[:proxyTokenId].to_s.empty? && !cfg[:proxyTokenSecret].to_s.empty?
        end
      end

      # Modal implementation of ModelHostingProvider via the Modal CLI / Python bridge.
      class Modal
        include ModalPricing
        include ModalHealth

        attr_reader :name, :capabilities

        def initialize(config = {})
          @cfg = config
          @name = 'modal'
          @capabilities = MODAL_CAPABILITIES
          @client = ModalApi::ModalClient.new(config)
          @deployed = {}
        end

        def deploy(spec, opts = {})
          Molecule::ModelHosting.assert_deployable(spec, capabilities, name)
          credentials!
          url = validated_deploy_url(spec)
          run_modal_deploy(spec, opts)
          record_deployed(spec)
          wait_healthy(spec, url, opts)
        end

        def get(id)
          credentials!
          row = @client.list_apps.find { |r| r[:description] == id }
          ep = row ? from_app_row(row, resolved) : nil
          ep ? enrich(ep) : nil
        end

        def list
          credentials!
          cfg = resolved
          @client.list_apps.filter_map { |r| from_app_row(r, cfg) }.map { |ep| enrich(ep) }
        end

        def scale(id, scaling)
          validate_scale(scaling)
          credentials!
          ep = get(id) || raise("model-hosting (modal): no endpoint #{id}")
          @client.update_autoscaler(id, ModalApi::MODAL_FUNCTION_NAME, scaling)
          @deployed[id] = { region: ep[:region], accelerator: ep[:accelerator], scaling:,
                            access: @deployed.dig(id, :access) }
          ep.merge(scaling:)
        end

        def remove(id)
          credentials!
          @client.stop_app(id)
          @deployed.delete(id)
          nil
        end

        def auth_headers(id)
          cfg = resolved
          return {} if @deployed.dig(id, :access) == 'public'
          return proxy_headers(cfg) if proxy_configured?(cfg)
          raise proxy_error if @deployed.dig(id, :access) == 'private'

          {}
        end

        def proxy_headers(cfg)
          { 'Modal-Key' => cfg[:proxyTokenId], 'Modal-Secret' => cfg[:proxyTokenSecret] }
        end

        def estimate(spec, load) = ModalPricing.estimate(spec, load)

        private

        def resolved = ModalApi.resolve_modal_config(@cfg)

        def credentials!
          cfg = resolved
          return if !cfg[:tokenId].to_s.empty? && !cfg[:tokenSecret].to_s.empty?

          raise Molecule::Secrets.config_not_configured_error('MODAL_TOKEN_ID / MODAL_TOKEN_SECRET',
                                                              'Modal model hosting')
        end

        def workspace!
          ws = resolved[:workspace]
          return ws unless ws.to_s.empty?

          raise Molecule::Secrets.config_not_configured_error('MODAL_WORKSPACE', 'Modal model hosting')
        end

        def validated_deploy_url(spec)
          cfg = resolved
          url = ModalApi.endpoint_url({ workspace: workspace!, environmentSuffix: cfg[:environmentSuffix] },
                                      spec[:name])
          raise proxy_error if spec[:access] == 'private' && !proxy_configured?(cfg)

          url
        end

        def run_modal_deploy(spec, opts)
          cfg = resolved
          source = ModalSource.app_source(spec, add_python: cfg[:addPython],
                                                startup_timeout_seconds: cfg[:startupTimeoutSeconds])
          Dir.mktmpdir('mol-model-hosting-modal-') do |dir|
            File.write(File.join(dir, 'app.py'), source, perm: 0o600)
            opts[:log]&.call("modal: deploying #{spec[:name]}")
            @client.deploy(dir, spec[:name], ModalSource.modal_secret_environment(spec))
          end
        end

        def record_deployed(spec)
          @deployed[spec[:name]] = { region: spec[:region], accelerator: spec[:accelerator],
                                     scaling: spec[:scaling], access: spec[:access] }
        end

        def enrich(endpoint)
          spec = @deployed[endpoint[:name]]
          return endpoint unless spec

          endpoint.merge(region: spec[:region], accelerator: spec[:accelerator], scaling: spec[:scaling])
        end
      end
    end
  end
end
