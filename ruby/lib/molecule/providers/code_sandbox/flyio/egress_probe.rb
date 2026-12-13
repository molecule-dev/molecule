# frozen_string_literal: true

require 'securerandom'
require_relative 'egress'
require_relative 'exec'
require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Helper methods for creating and cleaning up the throwaway egress-probe Machine.
        module EgressProbeMachine
          PROBE_MEMORY_MB = 256
          PROBE_LIFETIME_SECONDS = 300

          private

          def probe_project_id = "egress-probe-#{SecureRandom.hex(6)}"

          def create_probe_machine(app)
            machine = @client.request("/apps/#{app}/machines", method: 'POST',
                                                               body: { region: region, config: probe_machine_config })
            return machine[:id] if machine&.dig(:id)

            raise Support.translate('codeSandbox.flyio.error.probeCreateFailed', { app: },
                                    default: 'Fly egress probe Machine creation in app "{{app}}" returned no id.')
          end

          def probe_machine_config
            image = cfg(:egressProbeImage, :egress_probe_image) || cfg(:baseImage, :base_image) ||
                    @env['FLY_SANDBOX_IMAGE'] || ProviderConfig::DEFAULT_IMAGE
            {
              image:,
              env: { HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '', NO_PROXY: '', no_proxy: '' },
              metadata: { "#{@metadata_prefix}.egressProbe" => 'true' },
              guest: { cpus: 1, cpu_kind: 'shared', memory_mb: PROBE_MEMORY_MB },
              init: { exec: ['sleep', PROBE_LIFETIME_SECONDS.to_s] },
              restart: { policy: 'no' }, auto_destroy: true
            }
          end

          def destroy_probe(app, machine_id, app_created)
            return unless app

            delete_probe_machine(app, machine_id) if machine_id
            delete_probe_app(app) if app_per_project? && app_created
          end

          def delete_probe_machine(app, machine_id)
            @client.request("/apps/#{app}/machines/#{machine_id}?force=true", method: 'DELETE', null_on: [404])
          rescue StandardError => e
            Support.log(@logger, :warn, 'Failed to remove the Fly egress probe Machine',
                        { app:, machineId: machine_id, error: e })
          end

          def delete_probe_app(app)
            @client.request("/apps/#{app}", method: 'DELETE', null_on: [404])
          rescue StandardError => e
            Support.log(@logger, :warn, 'Failed to delete the Fly egress probe app — it may leak an empty app',
                        { app:, error: e })
          end
        end

        # Throwaway Machine egress verification (observes raw TCP connects and policy drift).
        module EgressProbe
          include EgressProbeMachine

          DEFAULT_PROBE_TIMEOUT_MS = 3000
          PROBE_EXEC_HEADROOM_SECONDS = 10

          def verify_egress
            targets = resolve_probe_targets
            return no_targets_verdict if targets.empty?

            run_egress_probe(targets, resolve_probe_timeout_ms)
          end

          private

          def resolve_probe_targets
            raw = cfg(:egressProbeTargets, :egress_probe_targets) ||
                  @env['SANDBOX_EGRESS_PROBE_TARGETS'] || Egress::DEFAULT_EGRESS_PROBE_TARGETS
            Egress.parse_egress_probe_targets(raw)
          end

          def no_targets_verdict
            {
              state: 'inconclusive',
              detail: 'No valid literal ip:port egress probe targets are configured.',
              remediation: 'Set SANDBOX_EGRESS_PROBE_TARGETS (or config.egressProbeTargets) to comma-separated ' \
                           'literal ip:port values — hostnames are rejected, and IPv6 literals must be bracketed.'
            }
          end

          def resolve_probe_timeout_ms
            configured = cfg(:egressProbeTimeoutMs, :egress_probe_timeout_ms) ||
                         parse_env_int(@env['SANDBOX_EGRESS_PROBE_TIMEOUT_MS'])
            configured ? configured.clamp(500, 15_000) : DEFAULT_PROBE_TIMEOUT_MS
          end

          def parse_env_int(raw)
            return nil if raw.nil? || raw.to_s.strip.empty?

            Integer(raw.to_s.strip, 10)
          rescue ArgumentError, TypeError
            nil
          end

          def run_egress_probe(targets, timeout_ms)
            state = { app: nil, machine_id: nil, owns_app: false }
            policy_ports = egress_allowed_ports
            allocate_probe_app!(state)
            state[:machine_id] = create_probe_machine(state[:app])
            wait_for_started(state[:app], state[:machine_id])
            execute_probe_verdict(state[:app], state[:machine_id], targets, timeout_ms, policy_ports)
          rescue StandardError => e
            probe_error_verdict(e)
          ensure
            destroy_probe(state[:app], state[:machine_id], state[:owns_app])
          end

          def allocate_probe_app!(state)
            5.times do
              break if try_allocate_probe_app(state)
            end
            raise 'Could not allocate a fresh Fly egress probe app name' if app_per_project? && !state[:owns_app]
            raise 'Could not resolve a Fly egress probe app' unless state[:app]
          end

          def try_allocate_probe_app(state)
            state[:app] = resolve_app(probe_project_id)
            ownership = { created: false }
            ensure_app(state[:app], private_routes: false, require_created: app_per_project?, ownership:)
            state[:owns_app] = ownership[:created]
            !app_per_project? || state[:owns_app]
          end

          def execute_probe_verdict(app, machine_id, targets, timeout_ms, policy_ports)
            seconds = ((timeout_ms.to_f / 1000.0).ceil + PROBE_EXEC_HEADROOM_SECONDS)
                      .clamp(1, MachineOps::MAX_WAIT_SECONDS)
            cmd = Egress.build_egress_probe_command(targets, timeout_ms)
            result = Exec.to_exec_result(raw_exec(app, machine_id).call(['sh', '-c', cmd], seconds))
            applied = read_applied_policy_ports(app)
            Egress.verdict_for_probe_exit(result[:exitCode],
                                          { app:, targets:, policyPorts: policy_ports, appliedPolicyPorts: applied })
          end

          def probe_error_verdict(error)
            {
              state: 'inconclusive',
              detail: "The Fly egress probe could not run: #{error.message}",
              remediation: 'Check that FLY_API_TOKEN can create apps and Machines in the organization, and that ' \
                           'the probe image is pullable by Fly and contains `node` and `sleep`.'
            }
          end
        end
      end
    end
  end
end
