# frozen_string_literal: true

require_relative 'errors'

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        # Bounded-concurrency ordered map with fail-fast worker cancellation.
        module Concurrency
          module_function

          def map_bounded(items, limit, &block)
            return [] if items.empty?
            return items.map(&block) if limit <= 1 || items.length == 1

            run_pool(items, [limit, items.length].min, block)
          end

          def run_pool(items, worker_count, block)
            state = { out: Array.new(items.length), next_idx: 0, failed: false, error: nil, mutex: Mutex.new }
            workers = worker_count.times.map { Thread.new { run_worker(items, state, block) } }
            workers.each(&:join)
            raise state[:error] if state[:failed]

            state[:out]
          end

          def run_worker(items, state, block)
            loop do
              index = claim_index(items, state)
              return unless index

              execute_item(items[index], index, state, block)
            end
          end

          def claim_index(items, state)
            state[:mutex].synchronize do
              return nil if state[:failed] || state[:next_idx] >= items.length

              idx = state[:next_idx]
              state[:next_idx] += 1
              idx
            end
          end

          def execute_item(item, index, state, block)
            result = block.call(item)
            state[:mutex].synchronize { state[:out][index] = result }
          rescue StandardError => e
            state[:mutex].synchronize do
              state[:error] ||= e
              state[:failed] = true
            end
          end
        end

        # Configuration, creation payload, and descriptor projection helpers for E2B::Provider.
        module ProviderHelpers
          private

          def merge_config(config, kwargs)
            base = config.is_a?(Hash) ? config.transform_keys(&:to_sym) : {}
            base.merge(kwargs)
          end

          def init_options(cfg)
            @api_key = Dispatch.pick_opt(cfg, :apiKey, :api_key, default: @env['E2B_API_KEY'] || '').to_s
            @template_id = Dispatch.pick_opt(cfg, :templateId, :template_id, default: @env['E2B_TEMPLATE_ID'] || 'base')
            @domain = Dispatch.pick_opt(cfg, :domain, default: @env['E2B_DOMAIN'] || DEFAULT_DOMAIN)
            @api_url = Dispatch.pick_opt(cfg, :apiUrl, :api_url, default: @env['E2B_API_URL'])
            @default_preview_port = Dispatch.pick_opt(cfg, :defaultPreviewPort, :default_preview_port,
                                                      default: DEFAULT_PREVIEW_PORT)
            @default_timeout_ms = Dispatch.pick_opt(cfg, :defaultTimeoutMs, :default_timeout_ms,
                                                    default: DEFAULT_TIMEOUT_MS)
            @default_allow_out = Array(Dispatch.pick_opt(cfg, :defaultAllowOut, :default_allow_out, default: []))
            @read_handle_store = Dispatch.pick_opt(cfg, :readHandleStore, :read_handle_store)
          end

          def init_adapters(cfg, client_override)
            @client_override = client_override || cfg[:client]
            @sdk = cfg[:sdk]
            @http = cfg[:http]
            @sleeper = cfg[:sleeper] || Kernel.method(:sleep)
            @clock = cfg[:clock] || -> { Time.now.to_f }
            @snapshot_gate = Dispatch.pick_opt(cfg, :snapshotGate, :snapshot_gate, default: SnapshotGate.default)
            @settle_probe_ms = Dispatch.pick_opt(cfg, :settleProbeMs, :settle_probe_ms,
                                                 default: SandboxProcess::SETTLE_PROBE_MS)
            @exit_report_grace_ms = Dispatch.pick_opt(cfg, :exitReportGraceMs, :exit_report_grace_ms,
                                                      default: SandboxProcess::EXIT_REPORT_GRACE_MS)
          end

          def validate_volume_mount!(norm)
            vol = Dispatch.pick_opt(norm, :volumeName, :volume_name)
            mount = Dispatch.pick_opt(norm, :volumeMountPath, :volume_mount_path)
            return unless vol && !vol.to_s.empty? && (mount.nil? || mount.to_s.empty?)

            raise Error,
                  "E2B requires a volumeMountPath alongside volumeName (\"#{vol}\"): " \
                  "a volume mounted at the workspace root would shadow the template's node_modules"
          end

          def build_create_opts(norm, on_timeout)
            opts = base_create_opts(norm, on_timeout)
            vol = Dispatch.pick_opt(norm, :volumeName, :volume_name)
            mount = Dispatch.pick_opt(norm, :volumeMountPath, :volume_mount_path)
            opts[:volumeMounts] = { mount => vol } if vol && !vol.to_s.empty?
            opts
          end

          def base_create_opts(norm, on_timeout)
            project_id = Dispatch.pick_opt(norm, :projectId, :project_id)
            labels = Dispatch.normalize_hash(norm[:labels])
            {
              timeoutMs: @default_timeout_ms, envs: norm[:env] || {},
              metadata: { projectId: project_id }.merge(labels),
              lifecycle: lifecycle_for(on_timeout)
            }
          end

          def lifecycle_for(on_timeout)
            return { onTimeout: 'kill', autoResume: false } if on_timeout == 'kill'

            { onTimeout: { action: 'pause', keepMemory: true }, autoResume: false }
          end

          def project_descriptor(info, fallback_id)
            meta = Dispatch.read_attr(info, :metadata) || {}
            started = Dispatch.to_iso(Dispatch.read_attr(info, :startedAt, :started_at))
            mount = Array(Dispatch.read_attr(info, :volumeMounts, :volume_mounts)).first
            {
              id: Dispatch.read_attr(info, :sandboxId, :sandbox_id) || fallback_id,
              projectId: Dispatch.read_attr(meta, :projectId, :project_id),
              status: Dispatch.to_core_status(Dispatch.read_attr(info, :state)), labels: meta,
              createdAt: started, startedAt: started, templateRef: Dispatch.read_attr(info, :templateId, :template_id),
              volumeName: mount ? Dispatch.read_attr(mount, :name) : nil, ports: []
            }
          end

          def filter_descriptors(descriptors, query)
            project_id = Dispatch.pick_opt(query, :projectId, :project_id)
            statuses = query[:statuses]
            labels = query[:labels]
            descriptors.select { |desc| matches_descriptor?(desc, project_id, statuses, labels) }
          end

          def matches_descriptor?(desc, project_id, statuses, labels)
            return false if project_id && desc[:projectId] != project_id
            return false if statuses && !statuses.include?(desc[:status])

            labels_match?(desc[:labels], labels)
          end

          def labels_match?(desc_labels, expected)
            return true unless expected.is_a?(Hash) && !expected.empty?

            actual = desc_labels.is_a?(Hash) ? desc_labels.transform_keys(&:to_s) : {}
            expected.all? { |k, v| actual[k.to_s] == v }
          end
        end
      end
    end
  end
end
