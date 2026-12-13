# frozen_string_literal: true

require_relative '../../../i18n'
require_relative '../../../logger'
require_relative 'access_shim'
require_relative 'errors'
require_relative 'http_client'
require_relative 'names'

module Molecule
  module Providers
    module CodeSandbox
      module FlyioSprites
        # Config resolution, creation policy setup, and descriptor helpers for FlyioSprites::Provider.
        module ProviderHelpers
          private

          def merge_config(config, kwargs)
            base = config.is_a?(Hash) ? config.transform_keys(&:to_sym) : {}
            base.merge(kwargs)
          end

          def init_config(cfg)
            @prefix = Dispatch.pick_opt(cfg, :namePrefix, :name_prefix, default: DEFAULT_NAME_PREFIX)
            @url_auth = Dispatch.pick_opt(cfg, :urlAuth, :url_auth, default: 'public')
            @default_network_rules = Dispatch.pick_opt(cfg, :defaultNetworkRules, :default_network_rules)
            @extra_vite_allowed_hosts = Dispatch.pick_opt(cfg, :extraViteAllowedHosts, :extra_vite_allowed_hosts)
            @egress_propagation_ms = Dispatch.pick_opt(cfg, :egressPropagationMs, :egress_propagation_ms,
                                                       default: EGRESS_POLICY_PROPAGATION_MS)
            @egress_poll_ms = Dispatch.pick_opt(cfg, :egressPollMs, :egress_poll_ms, default: EGRESS_POLICY_POLL_MS)
            @sleeper = cfg[:sleeper] || Kernel.method(:sleep)
            @clock = cfg[:clock] || -> { Time.now.to_f }
            @logger = cfg[:logger] || Molecule::Logger
          end

          def resolve_client(cfg, client_override)
            injected = client_override || cfg[:client]
            return injected if injected

            token = Dispatch.pick_opt(cfg, :token, default: @env['SPRITE_TOKEN'])
            raise_missing_token! if token.to_s.empty?

            base_url = Dispatch.pick_opt(cfg, :baseUrl, :base_url, default: @env['SPRITES_API_URL'] || DEFAULT_BASE_URL)
            timeout_ms = Dispatch.pick_opt(cfg, :requestTimeoutMs, :request_timeout_ms, default: 30_000)
            HttpClient.new(token:, base_url:, timeout_ms:, http: cfg[:http])
          end

          def raise_missing_token!
            raise Error, Molecule::I18n.t(
              'codeSandbox.sprites.error.noToken', nil,
              default: 'Sprites provider needs a token: set SPRITE_TOKEN or pass config.token.'
            )
          end

          def assert_no_template!(norm)
            tpl = Dispatch.pick_opt(norm, :templateId, :template_id)
            return if tpl.nil? || tpl.to_s.empty?

            raise Error, Molecule::I18n.t(
              'codeSandbox.sprites.error.templatesUnsupported',
              { templateId: tpl },
              default: 'Sprites cannot boot from template "{{templateId}}": checkpoints are per-sprite ' \
                       'and cannot seed a new one. Warm the pool instead.'
            )
          end

          def build_create_opts(norm)
            opts = { urlSettings: { auth: @url_auth }, waitForCapacity: true }
            opts[:environment] = norm[:env] if norm.key?(:env)
            res = build_resources_opt(norm[:resources])
            opts[:config] = res if res
            opts
          end

          def build_resources_opt(resources)
            return nil unless resources.is_a?(Hash)

            r = Dispatch.normalize_hash(resources)
            cfg = { cpus: r[:cpu], ramMB: Dispatch.pick_opt(r, :memoryMB, :memory_mb) }
            disk_mb = Dispatch.pick_opt(r, :diskMB, :disk_mb)
            cfg[:storageGB] = [1, (disk_mb.to_f / 1024.0).ceil].max if disk_mb&.positive?
            cfg
          end

          def project_descriptor(info)
            sname = Dispatch.read_attr(info, :name).to_s
            project_id = sname.start_with?(@prefix) ? sname.delete_prefix(@prefix) : nil
            created = Dispatch.to_iso(Dispatch.read_attr(info, :createdAt, :created_at))
            {
              id: sname, projectId: project_id,
              status: Names.map_sprite_status(Dispatch.read_attr(info, :status)),
              labels: {}, createdAt: created, startedAt: created,
              templateRef: nil, volumeName: nil, ports: []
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

            actual = desc_labels.transform_keys(&:to_s)
            expected.all? { |k, v| actual[k.to_s] == v }
          end
        end
      end
    end
  end
end
