# frozen_string_literal: true

require_relative 'endpoint'
require_relative 'support'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Builds Docker /containers/create request bodies with hardened security defaults.
        module CreateBuilder
          READONLY_PATHS = %w[
            /proc/asound /proc/bus /proc/fs /proc/irq /proc/sys /proc/sysrq-trigger
          ].freeze
          MASKED_PATHS = %w[
            /proc/kcore /proc/keys /proc/latency_stats /proc/sched_debug
            /proc/timer_list /proc/timer_stats /proc/self/environ /proc/1/environ
          ].freeze

          module_function

          def build_body(config, opts)
            ports = opts[:publish_ports]
            labels = build_labels(config, opts[:label_prefix])
            host_config = build_host_config(config, opts)
            body = {
              Image: opts[:image], Env: build_env(config), Labels: labels,
              HostConfig: host_config, ExposedPorts: ports.to_h { |p| ["#{p}/tcp", {}] }
            }
            cmd = Support.fetch_key(config, :command)
            body[:Cmd] = cmd.dup if cmd.is_a?(Array) && !cmd.empty?
            body
          end

          def build_env(config)
            env = Support.fetch_key(config, :env)
            env.is_a?(Hash) ? env.map { |k, v| "#{k}=#{v}" } : []
          end

          def build_labels(config, prefix)
            project_id = Support.opt(config, :projectId, :project_id)
            labels = { "#{prefix}.projectId" => project_id, "#{prefix}.managed" => 'true' }
            merge_caller_labels(labels, Support.fetch_key(config, :labels), prefix)
            vol = Support.opt(config, :volumeName, :volume_name)
            labels["#{prefix}.volumeName"] = vol if vol && !vol.empty?
            labels
          end

          def merge_caller_labels(labels, extra, prefix)
            return unless extra.is_a?(Hash)

            reserved = ["#{prefix}.projectId", "#{prefix}.managed"]
            extra.each do |key, value|
              k = key.to_s
              next if reserved.include?(k)

              labels[k] = value.to_s
            end
          end

          def build_host_config(config, opts)
            cfg = base_host_config(config, opts)
            vol = Support.opt(config, :volumeName, :volume_name)
            cfg[:Binds] = ["#{vol}:/workspace"] if vol && !vol.empty?
            policy = Support.opt(config, :restartPolicy, :restart_policy)
            cfg[:RestartPolicy] = { Name: policy } if policy && policy != 'no'
            cfg
          end

          def base_host_config(config, opts)
            mem_bytes = (opts[:memory_mb] * 1024 * 1024).round
            pids = Support.dig_field(config, :resources, :pidsLimit) ||
                   Support.dig_field(config, :resources, :pids_limit) || Endpoint::DEFAULT_PIDS_LIMIT
            {
              NanoCPUs: (opts[:cpu] * 1_000_000_000).round, Memory: mem_bytes, MemorySwap: mem_bytes * 2,
              Init: true, PidsLimit: pids, SecurityOpt: ['no-new-privileges'], CapDrop: ['ALL'],
              CapAdd: %w[CHOWN SETGID SETUID], PortBindings: port_bindings(opts[:publish_ports], opts[:publish_ip]),
              Tmpfs: { '/tmp' => 'rw,noexec,nosuid,size=256m' }, ReadonlyPaths: READONLY_PATHS,
              MaskedPaths: MASKED_PATHS, NetworkMode: opts[:network], ExtraHosts: ['host.docker.internal:host-gateway']
            }
          end

          def port_bindings(ports, host_ip)
            ports.to_h { |p| ["#{p}/tcp", [{ HostIp: host_ip, HostPort: '' }]] }
          end
        end
      end
    end
  end
end
