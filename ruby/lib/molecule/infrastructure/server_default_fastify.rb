# frozen_string_literal: true

require 'time'
require_relative '../bond'
require_relative '../middleware/body'
require_relative '../middleware/cookies'
require_relative '../middleware/cors'
require_relative '../process_lifecycle'
require_relative 'server_app'
require_relative 'server_errors'
require_relative 'server_lifecycle'

module Molecule
  module Infrastructure
    module ServerDefault
      # Ruby implementation of @molecule/api-server-default-fastify.
      module Fastify
        MISSING_BONDS = 'Wire the Fastify body parser, cookie parser, and CORS bonds before creating the server.'

        @server_created_hooks = []

        class << self
          def classify_tagged_error(error) = ServerErrors.classify_tagged_error(error, profile: :fastify)

          def send_sanitized_error(error, req, res)
            ServerErrors.send_sanitized_error(error, req, res, source: :fastify)
          end

          def create_fastify_lifecycle_provider = ServerLifecycle::StandaloneProvider.new
          def create_resource_router(**_options) = ServerExchange::Router.new

          def register_server_created_hook(&block)
            @server_created_hooks << block if block
          end

          def register_server_created_hook_fn(hook) = @server_created_hooks << hook
          def reset_for_tests = @server_created_hooks.clear

          def install_fastify_lifecycle(app, options = {}, production: false)
            provider = options[:provider] || create_fastify_lifecycle_provider
            ProcessLifecycle.provider = provider
            ServerLifecycle.mount_probes(app, provider)
            ServerLifecycle::Handle.new(server_label: 'Fastify', provider:,
                                        on_close: -> { app.close }, options:, production:)
          end

          def create_server(mount:, **options)
            production = options.fetch(:production, false)
            app = build_app(client_address: options[:client_address], trust_proxy: options[:trust_proxy])
            handle = install_lifecycle_if_enabled(app, options[:lifecycle], production)
            options[:setup]&.call
            verify_middleware_bonds!
            wire_pipeline(app, production:, before_body_parser: options[:before_body_parser], mount:)
            wire_lifecycle_hooks(app, handle)
            app
          end

          private

          def build_app(client_address:, trust_proxy:)
            ServerApp.new(
              error_handler: ->(err, req, res) { send_sanitized_error(err, req, res) },
              client_address:, trust_proxy:
            )
          end

          def install_lifecycle_if_enabled(app, lifecycle, production)
            return nil if lifecycle && lifecycle[:disabled]

            install_fastify_lifecycle(app, lifecycle || {}, production:)
          end

          def verify_middleware_bonds!
            return if Middleware::Body.parser? && Middleware::Cookies.parser? && Middleware::Cors.provider?

            raise MISSING_BONDS
          end

          def wire_pipeline(app, production:, before_body_parser:, mount:)
            app.use do |_req, res, next_fn|
              ServerErrors.apply_security_headers(res, production:)
              next_fn.call
            end
            app.use(MiddlewareBridge.adapt(Middleware::Cors.provider),
                    MiddlewareBridge.adapt(Middleware::Cookies.parser))
            before_body_parser&.call(app)
            mount_health_and_api(app, mount)
          end

          def mount_health_and_api(app, mount_fn)
            app.get('/health') { |_req, res, _nxt| res.json(status: 'ok', timestamp: Time.now.utc.iso8601(3)) }
            api = create_resource_router
            mounted = mount_fn.call(api) || api
            app.use(MiddlewareBridge.adapt(Middleware::Body.parser), prefix: '/api')
            app.route('/api', mounted)
          end

          def wire_lifecycle_hooks(app, handle)
            app.keep_alive_timeout = 65_000
            app.headers_timeout = 66_000
            app.on_listen { on_fastify_listen(app, handle) }
            app.on_close { handle&.uninstall }
          end

          def on_fastify_listen(app, handle)
            @server_created_hooks.slice!(0..).each { |hook| hook.call(app) }
            rt = Bond.get('realtime')
            rt.attach_http_server(app) if rt.respond_to?(:attach_http_server)
            handle&.install_signals
            handle&.mark_ready
          end
        end
      end
    end
  end
end
