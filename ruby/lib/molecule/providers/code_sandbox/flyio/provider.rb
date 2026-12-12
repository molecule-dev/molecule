# frozen_string_literal: true

require 'securerandom'
require 'uri'
require_relative 'api'
require_relative 'app_provisioning'
require_relative 'destruction'
require_relative 'egress'
require_relative 'egress_probe'
require_relative 'exec'
require_relative 'flycast'
require_relative 'ids'
require_relative 'lifecycle'
require_relative 'machine_creation'
require_relative 'machine_ops'
require_relative 'machine_updates'
require_relative 'private_routes'
require_relative 'reconciler'
require_relative 'sandbox'
require_relative 'storage'
require_relative 'templates'
require_relative 'types'
require_relative 'volume_provisioning'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Network, private-service, and egress-port configuration resolution for Provider.
        module ProviderNetworkConfig
          private

          def preview_service(action = @default_idle_action)
            return nil if cfg(:publicService, :public_service) == false

            {
              protocol: 'tcp',
              internal_port: cfg(:previewPort, :preview_port) || ProviderConfig::DEFAULT_PREVIEW_PORT,
              ports: [{ port: 80, handlers: ['http'], force_https: true }, { port: 443, handlers: %w[tls http] }],
              autostart: true, autostop: action, min_machines_running: 0
            }
          end

          def network_for(app)
            app_per_project? ? (cfg(:network) || app) : nil
          end

          def private_services(create_region = nil)
            return nil unless app_per_project?

            fallback = cfg(:privateServices, :private_services) ||
                       Flycast.parse_private_services(@env['FLY_SANDBOX_PRIVATE_SERVICES'])
            return fallback if create_region.nil? || create_region == ProviderConfig::DEFAULT_REGION

            resolve_regional_private_services(create_region, fallback)
          end

          def resolve_regional_private_services(create_region, fallback)
            variable = "FLY_SANDBOX_PRIVATE_SERVICES_#{create_region.tr('-', '_').upcase}"
            regional = lookup_regional_services(create_region, variable)
            raise_missing_regional_services!(create_region, variable) if !regional && fallback && !fallback.empty?

            regional || fallback
          end

          def lookup_regional_services(create_region, variable)
            by_region = cfg(:privateServicesByRegion, :private_services_by_region) || {}
            by_region[create_region] || by_region[create_region.to_sym] ||
              Flycast.parse_private_services(@env[variable])
          end

          def raise_missing_regional_services!(create_region, variable)
            raise "No Fly private services are configured for create region \"#{create_region}\"; " \
                  "set #{variable} (or config.privateServicesByRegion.#{create_region}). " \
                  "Refusing to reuse another region's tenant route."
          end

          def egress_allowed_ports(create_region = nil)
            Flycast.merge_egress_ports(configured_egress_ports, private_services(create_region))
          end

          def configured_egress_ports
            configured = cfg(:egressAllowedPorts, :egress_allowed_ports)
            if configured
              raise_empty_egress_ports! if configured.empty?
              return configured
            end

            Egress.parse_egress_allowed_ports(@env['FLY_SANDBOX_EGRESS_ALLOWED_PORTS'])
          end

          def raise_empty_egress_ports!
            raise Support.translate(
              'codeSandbox.flyio.error.emptyEgressPorts', nil,
              default: 'config.egressAllowedPorts is empty. Fly derives its deny-all default from an existing ' \
                       'allow rule and does not document a rule with no ports, so this provider refuses to send ' \
                       'one. Omit the option for no policy, or allow at least one port.'
            )
          end
        end

        # Core org/region/app configuration resolution for Provider.
        module ProviderConfig
          include ProviderNetworkConfig

          DEFAULT_IMAGE = 'registry.fly.io/molecule-sandbox:latest'
          DEFAULT_REGION = 'iad'
          DEFAULT_APP_PREFIX = 'mol-sandbox'
          DEFAULT_METADATA_PREFIX = 'molecule-sandbox'
          DEFAULT_PREVIEW_PORT = 5173
          WORKSPACE_PATH = '/workspace'
          LIST_PAGE_SIZE = 200
          LIST_MAX_PAGES = 50
          DEFAULT_FIND_MAX_APPS = 500

          private

          def cfg(camel, snake = nil) = Support.fetch_opt(@config, camel, snake)
          def org_slug = cfg(:orgSlug, :org_slug) || @env['FLY_ORG_SLUG'] || 'personal'

          def region(create_region = nil)
            # FLY_REGION is the API Machine's own location and is deliberately IGNORED.
            create_region || cfg(:region) || DEFAULT_REGION
          end

          def app_per_project?
            if Support.key_present?(@config, :appPerProject, :app_per_project)
              return cfg(:appPerProject, :app_per_project) != false
            end

            @env['FLY_SANDBOX_APP_PER_PROJECT'] != 'false'
          end

          def app_prefix = cfg(:appPrefix, :app_prefix) || @env['FLY_SANDBOX_APP_PREFIX'] || DEFAULT_APP_PREFIX
          def production_env? = %w[NODE_ENV RACK_ENV RAILS_ENV].any? { |k| @env[k] == 'production' }

          def resolve_app(project_id)
            app_per_project? ? Ids.app_name_for_project(app_prefix, project_id) : resolve_shared_app!
          end

          def resolve_shared_app!
            raise_shared_app_forbidden! if production_env?
            shared = cfg(:appName, :app_name) || @env['FLY_SANDBOX_APP']
            raise_missing_shared_app! if shared.to_s.empty?

            Support.log(@logger, :warn,
                        'Fly sandboxes are running in shared-app mode — every tenant shares one 6PN private ' \
                        'network and can reach every other tenant sandbox by private IPv6. Use per-project apps.',
                        { app: shared })
            shared
          end

          def raise_shared_app_forbidden!
            raise 'Shared-app mode is forbidden in production (via FLY_SANDBOX_APP_PER_PROJECT=false or ' \
                  'config.appPerProject=false): every Machine in one Fly app shares a 6PN private network, ' \
                  "so one tenant's sandbox can reach another tenant's dev-server ports by private IPv6. " \
                  'Use the default per-project apps, each on its own custom 6PN.'
          end

          def raise_missing_shared_app!
            raise Support.translate(
              'codeSandbox.flyio.error.noAppName', nil,
              default: 'Shared-app mode needs an app name — set FLY_SANDBOX_APP or config.appName, ' \
                       'or leave config.appPerProject at its default (true).'
            )
          end

          def find_max_apps
            raw = @env['FLY_FIND_MAX_APPS']
            return DEFAULT_FIND_MAX_APPS if raw.to_s.strip.empty?

            value = Integer(raw.to_s.strip, 10)
            value.positive? ? value : DEFAULT_FIND_MAX_APPS
          rescue ArgumentError, TypeError
            DEFAULT_FIND_MAX_APPS
          end
        end

        # Org-app discovery and validation helpers for Provider#find.
        module ProviderAppDiscovery
          private

          def apps_to_enumerate
            return [resolve_app('unused')] unless app_per_project?

            org = org_slug
            listing = fetch_org_app_listing!(org)
            filter_owned_apps!(validate_app_listing!(org, listing))
          end

          def fetch_org_app_listing!(org)
            @client.request("/apps?org_slug=#{URI.encode_www_form_component(org)}", require_json: true)
          rescue StandardError => e
            raise CausedError.new(
              Support.translate('codeSandbox.flyio.error.appListFailed', { org: },
                                default: 'Cannot enumerate Fly sandboxes: listing the apps of org "{{org}}" ' \
                                         'failed. Refusing to report a partial result.'), cause: e
            )
          end

          def validate_app_listing!(org, listing)
            apps = listing.is_a?(Hash) ? listing[:apps] : nil
            if !apps.is_a?(Array) || apps.any? do |a|
              !a.is_a?(Hash) || !a[:name].is_a?(String) || a[:name].strip.empty?
            end
              raise "Cannot enumerate Fly sandboxes: invalid app listing response for org \"#{org}\""
            end

            validate_app_listing_completeness!(org, listing, apps)
            apps
          end

          def validate_app_listing_completeness!(org, listing, apps)
            if listing_malformed?(listing, apps)
              raise "Cannot enumerate Fly sandboxes: incomplete or invalid app listing for org \"#{org}\""
            end

            total = listing[:total_apps]
            return unless total.is_a?(Integer) && apps.length < total

            raise_app_list_truncated!(org, apps.length, total)
          end

          def listing_malformed?(listing, apps)
            total = listing[:total_apps]
            !listing[:next_cursor].to_s.empty? ||
              apps.map { |a| a[:name] }.uniq.length != apps.length ||
              (!total.nil? && (!total.is_a?(Integer) || total.negative?))
          end

          def raise_app_list_truncated!(org, returned, total)
            raise Support.translate(
              'codeSandbox.flyio.error.appListTruncated', { org:, returned: returned.to_s, total: total.to_s },
              default: 'Fly returned {{returned}} of {{total}} apps for org "{{org}}" — this listing is ' \
                       'TRUNCATED, so some sandboxes would be missing from the result.'
            )
          end

          def filter_owned_apps!(apps)
            prefixes = Ids.app_name_namespace(app_prefix)[:searchPrefixes]
            owned = apps.map { |a| a[:name] }.select { |name| prefixes.any? { |p| name.start_with?(p) } }
            cap = find_max_apps
            return owned if owned.length <= cap

            raise_too_many_apps!(owned.length, cap)
          end

          def raise_too_many_apps!(count, cap)
            raise Support.translate(
              'codeSandbox.flyio.error.findTooManyApps', { count: count.to_s, max: cap.to_s },
              default: 'Refusing to enumerate {{count}} Fly sandbox apps (cap {{max}}): requests are paced ' \
                       'account-wide, so this sweep would take longer than the caller can wait. Raise ' \
                       'FLY_FIND_MAX_APPS deliberately rather than reading a partial sweep.'
            )
          end
        end

        # Fleet listing and query filtering mixed into Provider.
        module ProviderListing
          include ProviderAppDiscovery

          def list(_user_id = nil)
            app_per_project? ? list_org_sandboxes : list_shared_app_sandboxes
          end

          def find(query = nil)
            apps_to_enumerate.each_with_object([]) do |app, descriptors|
              append_matching_descriptors(descriptors, app, list_machines_for_find!(app), query)
            end
          end

          private

          def list_shared_app_sandboxes
            managed_key = :"#{@metadata_prefix}.managed"
            app = resolve_app('unused')
            machines = @client.request("/apps/#{app}/machines", null_on: [404])
            Array(machines).select { |m| m.dig(:config, :metadata, managed_key) == 'true' }
                           .map { |m| build_sandbox(app, m[:id], Ids.map_machine_state(m[:state] || 'created')) }
          end

          def list_org_sandboxes
            sandboxes = []
            cursor = nil
            ProviderConfig::LIST_MAX_PAGES.times do |page|
              cursor = consume_org_machines_page(sandboxes, cursor, page)
              break unless cursor
            end
            sandboxes
          end

          def consume_org_machines_page(sandboxes, cursor, page)
            resp = fetch_org_machines_page(cursor)
            collect_managed_org_machines(sandboxes, resp, :"#{@metadata_prefix}.managed")
            next_cur = resp&.dig(:next_cursor)
            next_cur = nil if next_cur.to_s.empty?
            warn_truncated_org_listing(sandboxes.length) if next_cur && page == ProviderConfig::LIST_MAX_PAGES - 1
            next_cur
          end

          def fetch_org_machines_page(cursor)
            query = "limit=#{ProviderConfig::LIST_PAGE_SIZE}"
            query = "#{query}&cursor=#{URI.encode_www_form_component(cursor)}" if cursor
            @client.request("/orgs/#{org_slug}/machines?#{query}")
          end

          def collect_managed_org_machines(sandboxes, resp, managed_key)
            Array(resp&.dig(:machines)).each do |m|
              next unless m.dig(:config, :metadata, managed_key) == 'true'

              sandboxes << build_sandbox(m[:app_name], m[:id], Ids.map_machine_state(m[:state] || 'created'))
            end
          end

          def warn_truncated_org_listing(returned)
            Support.log(@logger, :warn,
                        'Fly org-wide Machine listing hit its page cap and is TRUNCATED — some managed ' \
                        'sandboxes are missing from this result',
                        { org: org_slug, pages: ProviderConfig::LIST_MAX_PAGES, returned: })
          end

          def list_machines_for_find!(app)
            @client.request("/apps/#{app}/machines", null_on: [404], require_json: true) || []
          rescue StandardError => e
            raise CausedError.new(
              Support.translate('codeSandbox.flyio.error.findFailed', { app: },
                                default: 'Cannot enumerate Fly sandboxes: listing Machines in app "{{app}}" failed. ' \
                                         'Refusing to report a partial result — a caller reconciling against it ' \
                                         'would treat every unseen sandbox as gone.'), cause: e
            )
          end

          def append_matching_descriptors(descriptors, app, machines, query)
            managed_key = "#{@metadata_prefix}.managed"
            machines.each do |machine|
              desc = machine_to_descriptor(app, machine)
              descriptors << desc if desc[:labels][managed_key] == 'true' && descriptor_matches_query?(desc, query)
            end
          end

          def descriptor_matches_query?(desc, query)
            return true unless query.is_a?(Hash)

            matches_project?(desc, query) && matches_statuses?(desc, query) && matches_labels?(desc, query)
          end

          def matches_project?(desc, query)
            pid = Support.fetch_opt(query, :projectId, :project_id)
            pid.nil? || desc[:projectId] == pid
          end

          def matches_statuses?(desc, query)
            statuses = Support.fetch_opt(query, :statuses)
            !statuses.is_a?(Array) || statuses.empty? || statuses.include?(desc[:status])
          end

          def matches_labels?(desc, query)
            labels = Support.fetch_opt(query, :labels)
            !labels.is_a?(Hash) || labels.all? { |k, v| desc[:labels][k.to_s] == v }
          end
        end

        # Template store context and clamping helpers mixed into Provider.
        module ProviderTemplates
          private

          def template_context
            resolve_template_store_cache!
            build_template_context_hash
          end

          def build_template_context_hash
            {
              store: @template_store_cache, exec: ->(app, mid, cmd, ms) { exec_template_cmd(app, mid, cmd, ms) },
              ensureStarted: ->(app, mid) { start_machine(app, mid) }, parseSandboxId: Ids.method(:parse_sandbox_id),
              presignExpirySeconds: clamp_template_expiry, transferTimeoutMs: clamp_template_timeout,
              maxArchiveBytes: clamp_template_max_bytes, now: @now,
              warn: ->(msg, meta = nil) { Support.log(@logger, :warn, msg, meta) },
              debug: ->(msg, meta = nil) { Support.log(@logger, :debug, msg, meta) }
            }
          end

          def resolve_template_store_cache!
            return unless @template_store_cache == :unresolved

            @template_store_cache = Storage.create_template_store(@config, env: @env, fetch: @external_fetch, now: @now)
            return unless @template_store_cache

            Support.log(@logger, :info, 'Fly sandbox templates are enabled', { store: @template_store_cache.describe })
          end

          def exec_template_cmd(app, machine_id, command, timeout_ms)
            Exec.exec_command(raw_exec(app, machine_id), command, { cwd: '/', timeout: timeout_ms }, '/',
                              sleeper: @client.sleeper, now: @now, logger: @logger)
          end

          def clamp_template_expiry
            raw = cfg(:templateUrlExpirySeconds, :template_url_expiry_seconds) ||
                  Templates::DEFAULT_PRESIGN_EXPIRY_SECONDS
            raw.clamp(60, Storage::MAX_PRESIGN_EXPIRY_SECONDS)
          end

          def clamp_template_timeout
            raw = cfg(:templateTransferTimeoutMs, :template_transfer_timeout_ms) ||
                  Templates::DEFAULT_TRANSFER_TIMEOUT_MS
            [raw, 1000].max
          end

          def clamp_template_max_bytes
            raw = cfg(:templateMaxArchiveBytes, :template_max_archive_bytes) || Templates::MAX_ARCHIVE_BYTES
            raw.clamp(1, Templates::MAX_ARCHIVE_BYTES)
          end
        end

        # Create-attempt initialization and sandbox lookup helpers for Provider.
        module ProviderInternals
          include ProviderTemplates

          private

          def resolve_create_template!(config)
            tpl_id = Support.fetch_opt(config, :templateId, :template_id)
            return nil unless tpl_id

            found = Templates.read_template(template_context, tpl_id)
            return found[:manifest] if found

            raise Support.translate(
              'codeSandbox.flyio.error.templateMissing', { templateId: tpl_id },
              default: 'Cannot create a sandbox from template "{{templateId}}": it does not exist. ' \
                       'Commit it first with commitTemplate().'
            )
          end

          def validate_create_private_routes!(config, create_region)
            combined = (Support.fetch_opt(config, :env) || {})
                       .merge(Support.fetch_opt(config, :selfDeliveredEnv, :self_delivered_env) || {})
            Flycast.assert_private_routes_for_env(combined, private_services(create_region))
          end

          def provision_create_attempt(app, create_region, config, manifest, signal)
            attempt_id = SecureRandom.uuid
            begin_create_journal!(app, config, attempt_id)
            attempt = { attemptId: attempt_id, generation: 1, signal: }
            run_create_in_app(app, create_region, config, manifest, attempt)
          rescue StandardError
            mark_attempt_failed_quietly(app, attempt_id)
            raise
          end

          def begin_create_journal!(app, config, attempt_id)
            journal = journal_adapter
            return unless journal

            journal.assert_create_allowed
            pid = Support.fetch_opt(config, :projectId, :project_id)
            labels = Support.fetch_opt(config, :labels) || {}
            owner_id = (labels[:'molecule.production'] || labels['molecule.production'] || pid).to_s
            journal.begin_attempt(attemptId: attempt_id, projectId: pid, ownerProjectId: owner_id, appName: app)
          end

          def run_create_in_app(app, create_region, config, manifest, attempt)
            ensured = ensure_app(app, attempt:, create_region:)
            sandbox = create_in_app(app, ensured[:routes], config, manifest, attempt)
            Support.check_aborted!(attempt[:signal])
            journal_adapter&.assert_generation(attempt[:attemptId], attempt[:generation])
            journal_adapter&.mark_state(attempt[:attemptId], 'serving', sandbox.id)
            sandbox
          end

          def mark_attempt_failed_quietly(app, attempt_id)
            journal_adapter&.mark_state(attempt_id, 'failed')
          rescue StandardError => e
            Support.log(@logger, :warn, 'Could not mark a Fly create attempt failed',
                        { app:, createAttemptId: attempt_id, error: e })
          end

          def parse_id_or_warn(id, operation)
            Ids.parse_sandbox_id(id)
          rescue StandardError => e
            Support.log(@logger, :warn, "Cannot #{operation} Fly sandbox — malformed sandbox id", { id:, error: e })
            nil
          end

          def fetch_machine_for_read!(id, app, machine_id)
            @client.request("/apps/#{app}/machines/#{machine_id}", null_on: [404], require_json: true)
          rescue StandardError => e
            raise CausedError.new(
              Support.translate(
                'codeSandbox.flyio.error.getFailed', { id: },
                default: 'Cannot read Fly sandbox "{{id}}": the Fly API lookup failed, so whether it exists ' \
                         'is UNKNOWN — the Machine may still be running. This is not an absence answer; retry ' \
                         'or surface the error rather than treating the sandbox as gone.'
              ), cause: e
            )
          end
        end

        # Fly.io Machines implementation of SandboxProvider.
        # Deliberately omits `create_volume`, `remove_volume`, `volume_exists`, `publish_template`, `fetch_template`.
        class Provider
          include ProviderConfig
          include ProviderListing
          include ProviderInternals
          include LifecycleHelpers
          include Reconciler
          include Destruction
          include AppProvisioning
          include PrivateRoutes
          include VolumeProvisioning
          include MachineCreation
          include EgressProbe
          include MachineOps
          include MachineUpdates

          HOSTING_CAPABILITIES = { longLived: true, routable: true }.freeze

          attr_reader :name, :hosting_capabilities, :default_idle_action, :supports_regional_egress_reconciliation

          def initialize(config = {}, client: nil, store: :unset, **kwargs)
            @config = (config.is_a?(Hash) ? config.dup : {}).merge(kwargs)
            @env = @config[:env] || ENV
            @now = @config[:now]
            @logger = @config[:logger]
            @external_fetch = @config[:external_fetch] || @config[:fetch] || @config[:http]
            init_metadata_and_defaults
            init_store_cache(store)
            @client = client || build_default_client
          end

          def app_name_for_project(project_id) = Ids.app_name_for_project(app_prefix, project_id)

          def create(config = {}, sig = nil, signal: nil, **kwargs)
            opts = if kwargs.empty?
                     config
                   else
                     (config.is_a?(Hash) ? config.merge(kwargs) : kwargs)
                   end
            manifest = resolve_create_template!(opts)
            create_region = region(Support.fetch_opt(opts, :region))
            validate_create_private_routes!(opts, create_region)
            app = resolve_app(Support.fetch_opt(opts, :projectId, :project_id))
            provision_create_attempt(app, create_region, opts, manifest, signal || sig || AbortController.new.signal)
          end

          def get(id)
            parsed = parse_id_or_warn(id, 'get')
            return nil unless parsed

            machine = fetch_machine_for_read!(id, parsed[:app], parsed[:machineId])
            return nil if machine.nil? || machine[:state] == 'destroyed'

            build_sandbox(parsed[:app], machine[:id], Ids.map_machine_state(machine[:state] || 'created'))
          end

          def describe(id)
            parsed = parse_id_or_warn(id, 'describe')
            return nil unless parsed

            machine = fetch_machine_for_read!(id, parsed[:app], parsed[:machineId])
            return nil if machine.nil? || machine[:state] == 'destroyed'

            machine_to_descriptor(parsed[:app], machine)
          end

          def commit_template(options) = Templates.commit_template(template_context, options)
          def get_template(template_id) = Templates.get_template(template_context, template_id)
          def list_templates(options = nil) = Templates.list_templates(template_context, options)
          def remove_template(template_id) = Templates.remove_template(template_context, template_id)
          alias delete_template remove_template

          private

          attr_reader :client, :metadata_prefix, :external_fetch

          def now_clock = @now
          def logger_obj = @logger

          def init_metadata_and_defaults
            @name = 'flyio'
            @supports_regional_egress_reconciliation = true
            @hosting_capabilities = HOSTING_CAPABILITIES
            @default_idle_action = cfg(:autostop) || 'off'
            @metadata_prefix = cfg(:metadataPrefix, :metadata_prefix) || DEFAULT_METADATA_PREFIX
            @warned_no_file_watch = false
          end

          def init_store_cache(store)
            @template_store_cache = if store != :unset
                                      store
                                    elsif Support.key_present?(@config, :storage, :store)
                                      cfg(:storage, :store)
                                    else
                                      :unresolved
                                    end
          end

          def build_default_client
            FlyApiClient.new(
              token: -> { cfg(:apiToken, :api_token) || @env['FLY_API_TOKEN'] || @env['FLY_ACCESS_TOKEN'] },
              base_url: Api.normalize_api_url(cfg(:apiUrl, :api_url) || @env['FLY_API_HOSTNAME']),
              timeout_ms: cfg(:requestTimeoutMs, :request_timeout_ms),
              fetch: @config[:fetch] || @config[:fetchImpl] || @config[:http],
              sleeper: @config[:sleeper] || @config[:sleep],
              env: @env, now: @now, logger: @logger
            )
          end

          def build_sandbox(app, machine_id, initial_status)
            Sandbox.new(self, app, machine_id, initial_status)
          end

          def warn_no_file_watch_once
            return if @warned_no_file_watch

            @warned_no_file_watch = true
            Support.log(@logger, :warn,
                        'onFileChange is not supported by the Fly.io sandbox provider — the Machines API ' \
                        'exposes no filesystem-event channel. The callback will never fire; poll with ' \
                        'readDir/readFile if you need change detection.')
          end
        end
      end
    end
  end
end
