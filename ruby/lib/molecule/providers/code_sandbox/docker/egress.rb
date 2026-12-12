# frozen_string_literal: true

require 'json'
require_relative 'egress_probe'
require_relative 'support'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Leg-2 host-gateway INPUT-chain probe orchestration.
        module EgressHostLeg
          MISSING_GATEWAY_DETAIL = [
            'could not determine the host-gateway IP, so the INPUT-chain deny ',
            '(host-bound ports: SSH, Redis, monitoring, the MinIO console, this API) ',
            "could not be verified. #{EgressProbe::REMEDIATION}"
          ].join.freeze
          COLLISION_DETAIL = 'every candidate port collided with SANDBOX_ALLOWED_HOST_PORTS'

          module_function

          def probe_host_port(ctx, timeout_ms, env)
            gateway = EgressContainer.resolve_host_gateway_ip(ctx)
            return { result: 'inconclusive', detail: MISSING_GATEWAY_DETAIL } unless gateway

            port = EgressProbe.pick_ephemeral_port(ctx, env)
            return { result: 'inconclusive', detail: COLLISION_DETAIL } if port.zero?

            run_host_port_pair(ctx, gateway, port, timeout_ms, env)
          end

          def run_host_port_pair(ctx, gateway, port, timeout_ms, env)
            listener_name = "#{EgressProbe::PROBE_NAME_PREFIX}l-#{EgressProbe.probe_token(ctx)}"
            client_name = "#{EgressProbe::PROBE_NAME_PREFIX}c-#{EgressProbe.probe_token(ctx)}"
            execute_host_port_probe(ctx, { gateway:, port:, timeout_ms:, env:, listener_name:, client_name: })
          rescue StandardError => e
            { result: 'inconclusive', detail: e.message }
          ensure
            EgressContainer.remove_probe_container(ctx, listener_name)
            EgressContainer.remove_probe_container(ctx, client_name)
          end

          def execute_host_port_probe(ctx, opts)
            script = Egress.build_listener_script(opts[:port], opts[:timeout_ms] + 5_000)
            listener = EgressContainer.start_probe_container(ctx, opts[:listener_name], script,
                                                             { NetworkMode: 'host' })
            return inconclusive("host listener could not start: #{listener[:failure]}") if listener[:failure]

            unless EgressContainer.listener_ready?(ctx, listener[:id], opts[:env])
              return inconclusive("listener on #{opts[:gateway]}:#{opts[:port]} never reported ready")
            end

            run_host_port_client(ctx, opts)
          end

          def run_host_port_client(ctx, opts)
            gateway, port, timeout_ms = opts.values_at(:gateway, :port, :timeout_ms)
            script = Egress.build_probe_script([{ host: gateway, port: }], timeout_ms)
            net_cfg = { NetworkMode: Support.fetch_key(ctx, :network) }
            client = EgressContainer.start_probe_container(ctx, opts[:client_name], script, net_cfg)
            return inconclusive("host-port client could not start: #{client[:failure]}") if client[:failure]

            code = EgressContainer.wait_for_exit(ctx, client[:id], timeout_ms + 10_000)
            classify_host_port(ctx, gateway, port, code)
          end

          def classify_host_port(ctx, gateway, port, code)
            return reachable_host(ctx, gateway, port) if code == EgressProbe::EXIT_OPEN
            if code == EgressProbe::EXIT_BLOCKED
              return { result: 'blocked', detail: "host #{gateway}:#{port} refused (INPUT deny verified)" }
            end

            inconclusive("host-port probe exited #{code.nil? ? 'null' : code}")
          end

          def reachable_host(ctx, gateway, port)
            net_name = Support.fetch_key(ctx, :network)
            detail = "a container on \"#{net_name}\" opened TCP to the host at #{gateway}:#{port}, " \
                     'which is NOT an allowed host port. The INPUT-chain deny is not in effect, ' \
                     'so sandboxes can reach host-bound services ' \
                     "(SSH, Redis, monitoring, the MinIO console, this API). #{EgressProbe::REMEDIATION}"
            { result: 'reachable', detail: }
          end

          def inconclusive(reason)
            { result: 'inconclusive', detail: "#{reason} (INPUT-chain deny unverified)" }
          end
        end

        # Two-leg Docker egress firewall verification (DOCKER-USER outbound + INPUT host-bound).
        module Egress
          module_function

          def build_probe_script(targets, timeout_ms)
            normalized = targets.map { |t| { host: Support.fetch_key(t, :host), port: Support.fetch_key(t, :port) } }
            exit_expr = "open>0?#{EgressProbe::EXIT_OPEN}:#{EgressProbe::EXIT_BLOCKED}"
            "const net=require('net');const ts=#{JSON.generate(normalized)};let open=0,left=ts.length;" \
              "const done=()=>{if(--left===0)process.exit(#{exit_expr})};" \
              'for(const t of ts){const s=net.connect({host:t.host,port:t.port});' \
              "s.setTimeout(#{timeout_ms});s.on('connect',()=>{open++;s.destroy();done()});" \
              "s.on('timeout',()=>{s.destroy();done()});s.on('error',()=>done())}"
          end

          def build_listener_script(port, timeout_ms)
            "const net=require('net');let settled=false;" \
              'const exit=(c)=>{if(settled)return;settled=true;process.exit(c);};' \
              "const s=net.createServer((c)=>{c.destroy();exit(#{EgressProbe::EXIT_LISTENER_ACCEPTED});});" \
              "s.on('error',()=>exit(40));" \
              "s.listen(#{port},'0.0.0.0',()=>{console.log('#{EgressProbe::LISTENER_READY_MARKER}');});" \
              "setTimeout(()=>exit(#{EgressProbe::EXIT_LISTENER_IDLE}),#{timeout_ms});"
          end

          def verify_docker_egress(ctx)
            env = Support.fetch_key(ctx, :env) || ENV
            targets = EgressProbe.probe_targets(env)
            return no_targets_verdict if targets.empty?

            timeout_ms = EgressProbe.int_env(env['SANDBOX_EGRESS_PROBE_TIMEOUT_MS'], 3_000, 500, 15_000)
            outbound = run_outbound_leg(ctx, targets, timeout_ms)
            return open_verdict(outbound[:detail]) if outbound[:result] == 'reachable'

            combine_legs(ctx, outbound, EgressHostLeg.probe_host_port(ctx, timeout_ms, env))
          end

          def no_targets_verdict
            { state: 'inconclusive', detail: 'No valid literal ip:port probe targets configured.',
              remediation: 'Set SANDBOX_EGRESS_PROBE_TARGETS to comma-separated ip:port values.' }
          end

          def open_verdict(detail)
            { state: 'open', detail:, remediation: EgressProbe::REMEDIATION }
          end

          def combine_legs(ctx, outbound, host_bound)
            return open_verdict(host_bound[:detail]) if host_bound[:result] == 'reachable'
            return inconclusive_verdict(ctx, outbound, host_bound) if any_inconclusive?(outbound, host_bound)

            { state: 'filtered', detail: "both legs denied — #{outbound[:detail]}; #{host_bound[:detail]}" }
          end

          def any_inconclusive?(outbound, host_bound)
            outbound[:result] == 'inconclusive' || host_bound[:result] == 'inconclusive'
          end

          def inconclusive_verdict(ctx, outbound, host_bound)
            parts = [outbound, host_bound].select { |l| l[:result] == 'inconclusive' }.map { |l| l[:detail] }
            image = Support.opt(ctx, :baseImage, :base_image)
            remediation = "Ensure the Docker daemon is reachable and the base image (\"#{image}\") " \
                          "is present. #{EgressProbe::REMEDIATION}"
            { state: 'inconclusive', detail: "egress could not be fully verified: #{parts.join('; ')}", remediation: }
          end

          def run_outbound_leg(ctx, targets, timeout_ms)
            name = "#{EgressProbe::PROBE_NAME_PREFIX}o-#{EgressProbe.probe_token(ctx)}"
            started = EgressContainer.start_probe_container(ctx, name, build_probe_script(targets, timeout_ms),
                                                            { NetworkMode: Support.fetch_key(ctx, :network) })
            if started[:failure]
              return { result: 'inconclusive', detail: "outbound probe could not run: #{started[:failure]}" }
            end

            code = EgressContainer.wait_for_exit(ctx, started[:id], (timeout_ms * targets.length) + 10_000)
            classify_outbound(ctx, targets, code)
          ensure
            EgressContainer.remove_probe_container(ctx, name)
          end

          def classify_outbound(ctx, targets, code)
            net_name = Support.fetch_key(ctx, :network)
            return reachable_outbound(net_name, targets) if code == EgressProbe::EXIT_OPEN

            if code == EgressProbe::EXIT_BLOCKED
              detail = "raw connects from \"#{net_name}\" to #{targets.length} public target(s) " \
                       'were refused or timed out'
              return { result: 'blocked', detail: }
            end

            detail = "outbound probe exited #{code.nil? ? 'null' : code} — it did not complete its attempts"
            { result: 'inconclusive', detail: }
          end

          def reachable_outbound(net_name, targets)
            list = targets.map { |t| "#{t[:host]}:#{t[:port]}" }.join(' or ')
            detail = "a container on \"#{net_name}\" reached #{list} directly — " \
                     "outbound egress is NOT filtered. #{EgressProbe::REMEDIATION}"
            { result: 'reachable', detail: }
          end
        end
      end
    end
  end
end
