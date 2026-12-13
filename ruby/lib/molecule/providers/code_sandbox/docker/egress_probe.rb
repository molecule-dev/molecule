# frozen_string_literal: true

require 'json'
require_relative 'support'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Constants, env parsers, and port/gateway discovery for egress verification.
        module EgressProbe
          EXIT_BLOCKED = 0
          EXIT_OPEN = 9
          EXIT_LISTENER_ACCEPTED = 10
          EXIT_LISTENER_IDLE = 11
          LISTENER_READY_MARKER = 'MOL_LISTENER_READY'
          PROBE_NAME_PREFIX = 'mol-egress-probe-'
          HOST_PROBE_PORT_MIN = 41_000
          HOST_PROBE_PORT_MAX = 45_000
          REMEDIATION = 'Apply the host default-deny for the sandbox subnet ' \
                        '(scripts/provision-egress-firewall.sh), then re-check.'
          BLANK_ENV = %w[
            HTTP_PROXY= HTTPS_PROXY= http_proxy= https_proxy=
            NO_PROXY= no_proxy= NODE_USE_ENV_PROXY= NODE_OPTIONS=
          ].freeze

          module_function

          def probe_token(ctx)
            rng = Support.fetch_key(ctx, :random) || Random
            rng.rand(36**10).to_s(36).rjust(10, '0')[0, 10]
          end

          def int_env(raw, fallback, min, max)
            match = /\A\s*([+-]?\d+)/.match(raw.to_s)
            value = match ? match[1].to_i : fallback
            value.clamp(min, max)
          end

          def probe_targets(env)
            raw = env['SANDBOX_EGRESS_PROBE_TARGETS'] || '1.1.1.1:443,8.8.8.8:443'
            raw.split(',').filter_map { |entry| parse_target(entry) }
          end

          def parse_target(entry)
            match = /\A\s*(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})\s*\z/.match(entry)
            return nil unless match

            port = match[2].to_i
            return nil unless Support.valid_ipv4?(match[1]) && port.positive? && port < 65_536

            { host: match[1], port: }
          end

          def allowed_host_ports(env)
            raw = env['SANDBOX_ALLOWED_HOST_PORTS'] || [
              env['SANDBOX_EGRESS_PROXY_PORT'] || '3129',
              env['SANDBOX_DB_PORT'] || '5432',
              env['MINIO_PORT'] || '9000'
            ].join(',')
            Set.new(raw.split(',').filter_map { |s| valid_port_int(s) })
          end

          def valid_port_int(str)
            return nil unless /\A\s*\d+\s*\z/.match?(str)

            port = str.strip.to_i
            port.positive? && port < 65_536 ? port : nil
          end

          def pick_ephemeral_port(ctx, env)
            allowed = allowed_host_ports(env)
            rng = Support.fetch_key(ctx, :random) || Random
            8.times do
              candidate = HOST_PROBE_PORT_MIN + rng.rand(HOST_PROBE_PORT_MAX - HOST_PROBE_PORT_MIN)
              return candidate unless allowed.include?(candidate)
            end
            0
          end
        end

        # Throwaway probe container creation, readiness polling, wait, and cleanup.
        module EgressContainer
          HARDENED_HOST_CONFIG = {
            AutoRemove: false, RestartPolicy: { Name: '' }, Memory: 128 * 1024 * 1024,
            MemorySwap: 128 * 1024 * 1024, NanoCPUs: 250_000_000, PidsLimit: 32, CapDrop: ['ALL'],
            SecurityOpt: ['no-new-privileges'], ReadonlyRootfs: true,
            Tmpfs: { '/tmp' => 'rw,noexec,nosuid,size=8m' }.freeze
          }.freeze

          module_function

          def start_probe_container(ctx, name, script, host_config)
            body = probe_container_body(ctx, script, host_config)
            created = Support.invoke_request(Support.fetch_key(ctx, :request), "/containers/create?name=#{name}",
                                             'POST', body)
            id = Support.fetch_key(created, :Id)
            Support.invoke_request(Support.fetch_key(ctx, :request), "/containers/#{id}/start", 'POST')
            { id: }
          rescue StandardError => e
            { failure: e.message }
          end

          def probe_container_body(ctx, script, host_config)
            prefix = Support.opt(ctx, :labelPrefix, :label_prefix)
            {
              Image: Support.opt(ctx, :baseImage, :base_image), Cmd: ['node', '-e', script],
              Env: EgressProbe::BLANK_ENV, Labels: { "#{prefix}.egress-probe" => 'true' },
              Tty: true, HostConfig: HARDENED_HOST_CONFIG.merge(host_config)
            }
          end

          def remove_probe_container(ctx, ref)
            Support.invoke_request(Support.fetch_key(ctx, :request), "/containers/#{ref}?force=true", 'DELETE')
          rescue StandardError => e
            Support.log_event(ctx, :warn, 'Failed to remove egress probe container', { ref:, error: e })
          end

          def wait_for_exit(ctx, id, timeout_ms)
            waited = Support.invoke_request(Support.fetch_key(ctx, :request), "/containers/#{id}/wait",
                                            'POST', nil, { timeout_ms: })
            code = Support.fetch_key(waited, :StatusCode)
            code.is_a?(Numeric) ? code : nil
          rescue StandardError
            nil
          end

          def resolve_host_gateway_ip(ctx)
            gateway_from_info(ctx) || gateway_from_bridge(ctx)
          end

          def gateway_from_info(ctx)
            info = Support.invoke_request(Support.fetch_key(ctx, :request), '/info')
            gw = Support.fetch_key(info, :HostGatewayIP)
            gw && Support.valid_ip?(gw) ? gw : nil
          rescue StandardError
            nil
          end

          def gateway_from_bridge(ctx)
            bridge = Support.invoke_request(Support.fetch_key(ctx, :request), '/networks/bridge')
            configs = Support.dig_field(bridge, :IPAM, :Config)
            entry = Array(configs).find { |c| Support.valid_ip?(Support.fetch_key(c, :Gateway)) }
            entry ? Support.fetch_key(entry, :Gateway) : nil
          rescue StandardError
            nil
          end

          def listener_ready?(ctx, listener_id, env)
            budget = EgressProbe.int_env(env['SANDBOX_EGRESS_LISTENER_READY_MS'], 5_000, 100, 30_000)
            sleeper = Support.fetch_key(ctx, :sleeper) || Support.default_sleeper
            waited = 0
            while waited < budget
              return true if fetch_logs(ctx, listener_id).include?(EgressProbe::LISTENER_READY_MARKER)

              sleeper.call(100)
              waited += 100
            end
            false
          end

          def fetch_logs(ctx, id)
            Support.invoke_request(Support.fetch_key(ctx, :request), "/containers/#{id}/logs?stdout=1&stderr=1").to_s
          rescue StandardError
            ''
          end
        end
      end
    end
  end
end
