# frozen_string_literal: true

require_relative 'egress'
require_relative 'errors'
require_relative 'http_client'
require_relative 'provider_helpers'
require_relative 'provider_lifecycle'
require_relative 'provider_passive'
require_relative 'provider_templates'
require_relative 'provider_volumes'
require_relative 'sandbox'
require_relative 'sdk_adapter'
require_relative 'snapshot_gate'

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        DEFAULT_PREVIEW_PORT = 5173
        DEFAULT_TIMEOUT_MS = 60 * 60 * 1000
        DEFAULT_DOMAIN = 'e2b.app'
        LIST_CONNECT_CONCURRENCY = 16

        # E2B implementation of Molecule's SandboxProvider contract.
        class Provider
          include ProviderHelpers
          include ProviderLifecycle
          include ProviderVolumes
          include ProviderTemplates
          include ProviderPassive

          HOSTING_CAPABILITIES = { longLived: false, routable: false }.freeze

          attr_reader :name, :hosting_capabilities

          def initialize(config = {}, client_override = nil, **kwargs)
            merged = merge_config(config, kwargs)
            @env = merged[:env] || ENV
            @name = 'e2b'
            @hosting_capabilities = HOSTING_CAPABILITIES
            init_options(merged)
            init_adapters(merged, client_override)
            @read_handles = {}
            @cached_client = nil
            @client_mutex = Mutex.new
          end

          def create(config) = create_sandbox(config, 'pause')
          def get(id) = connect_handle(id, true)

          def describe(id)
            client_ref = client
            unless Dispatch.supports?(client_ref, :get_info, :getInfo)
              raise Error, 'E2B client does not expose getInfo(); cannot describe a sandbox'
            end

            info = fetch_info_or_nil(client_ref, id)
            info ? project_descriptor(info, id) : nil
          end

          def list(_user_id = nil)
            client_ref = client
            obs = @snapshot_gate.observe_snapshot_listing { Dispatch.invoke(client_ref, %i[list], {}) }
            items = obs[:value].is_a?(Array) ? obs[:value] : Array(Dispatch.read_attr(obs[:value], :sandboxes))
            Concurrency.map_bounded(items, LIST_CONNECT_CONCURRENCY) do |item|
              resolve_list_item(client_ref, item, obs[:snapshotIds])
            end.compact
          end

          def find(query = nil)
            client_ref = client
            descriptors = live_sandboxes.filter_map { |item| descriptor_for_item(client_ref, item) }
            filter_descriptors(descriptors, Dispatch.normalize_hash(query))
          end

          def destroy(id)
            client_ref = client
            if Dispatch.supports?(client_ref, :kill)
              @snapshot_gate.after_snapshots(id) { Dispatch.invoke(client_ref, %i[kill], id, {}) }
              return nil
            end
            destroy_via_connect(client_ref, id)
          end

          def verify_egress
            handle = create_egress_probe_sandbox
            return handle unless handle.is_a?(Sandbox)

            verdict = Egress.probe_sandbox(handle)
            leaked = Egress.destroy_probe(self, handle.id)
            leaked ? verdict.merge(detail: "#{verdict[:detail]} #{leaked}") : verdict
          end

          private

          def client
            return @client_override if @client_override
            raise Error, 'E2B provider requires an API key (config.apiKey or E2B_API_KEY)' if @api_key.empty?

            @client_mutex.synchronize { @cached_client ||= build_default_client }
          end

          def build_default_client
            return SdkAdapter.wrap_sdk(@sdk, @api_key) if @sdk

            HttpClient.new(api_key: @api_key, domain: @domain, api_url: @api_url, http: @http)
          end

          def live_sandboxes
            listed = Dispatch.invoke(client, %i[list], {})
            listed.is_a?(Array) ? listed : Array(Dispatch.read_attr(listed, :sandboxes))
          end
        end
      end
    end
  end
end
