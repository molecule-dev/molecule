# frozen_string_literal: true

require 'time'
require_relative '../bond'
require_relative '../logger'
require_relative '../middleware/body'
require_relative '../middleware/cookies'
require_relative '../middleware/cors'
require_relative '../process_lifecycle'
require_relative '../providers/lifecycle/express'
require_relative '../secrets'
require_relative 'server_app'
require_relative 'server_errors'

module Molecule
  module Infrastructure
    module ServerDefault
      # Internal app builder for @molecule/api-server-default-express.
      module ExpressBuilder
        module_function

        def build_app(opts, lifecycle_provider)
          app = ServerApp.new(error_handler: ->(err, req, res) { Express.error_middleware(err, req, res) })
          app.disable('x-powered-by')
          app.use(Express.security_headers_middleware(env: opts[:env] || ENV))
          handle = install_lifecycle(app, lifecycle_provider, opts[:lifecycle])
          mount_middleware_stack(app, opts[:pre_body_parser])
          mount_routes(app, opts)
          [app, handle]
        end

        def install_lifecycle(app, lifecycle_provider, lifecycle_opts)
          return nil unless lifecycle_provider

          extra = (lifecycle_opts || {}).except(:disabled)
          Providers::Lifecycle::Express.install_express_lifecycle(
            app:, provider: lifecycle_provider, wire_provider: false, **extra
          )
        end

        def mount_middleware_stack(app, pre_body_parser)
          body_mw = lazy_middleware { Middleware::Body.parser }
          cookie_mw = lazy_middleware { Middleware::Cookies.parser }
          cors_mw = lazy_middleware { Middleware::Cors.provider }
          return mount_custom_order(app, cors_mw, cookie_mw, body_mw, pre_body_parser) if pre_body_parser

          app.use(body_mw, cookie_mw, cors_mw)
        end

        def lazy_middleware(&resolve)
          ->(req, res, nxt) { MiddlewareBridge.adapt(resolve.call).call(req, res, nxt) }
        end

        def mount_custom_order(app, cors_mw, cookie_mw, body_mw, pre_body_parser)
          app.use(cors_mw, cookie_mw)
          pre_body_parser.call(app)
          app.use(body_mw)
        end

        def mount_routes(app, opts)
          opts[:pre_api_router]&.call(app)
          router_mod = opts[:get_router].call
          router = router_mod.is_a?(Hash) ? (router_mod[:router] || router_mod['router']) : router_mod
          app.route('/api', router) if router
          app.get('/health') { |_req, res, _nxt| res.json(status: 'ok', timestamp: Time.now.utc.iso8601(3)) }
        end

        def attach_bonded_realtime(server)
          rt = Bond.get('realtime')
          rt.attach_http_server(server) if rt.respond_to?(:attach_http_server)
        end
      end

      # Ruby implementation of @molecule/api-server-default-express.
      module Express
        @active_lifecycle = nil
        @server_created_hooks = []

        class << self
          def classify_tagged_error(error) = ServerErrors.classify_tagged_error(error, profile: :express)

          def error_middleware(error, req, res, _next = nil)
            ServerErrors.send_express_error(error, req, res)
          end

          def security_headers_middleware(env: ENV)
            lambda do |_req, res, next_fn|
              ServerErrors.apply_security_headers(res, production: env['NODE_ENV'] == 'production')
              next_fn.call
            end
          end

          def register_server_created_hook(&block)
            @server_created_hooks << block if block
          end

          def register_server_created_hook_fn(hook) = @server_created_hooks << hook
          def drain_server_created_hooks(server) = @server_created_hooks.slice!(0..).each { |hook| hook.call(server) }

          def reset_for_tests
            @active_lifecycle&.uninstall
            @active_lifecycle = nil
            @server_created_hooks.clear
          end

          def create_server_factory(**opts)
            env = opts[:env] || ENV
            ->(port = nil) { boot_server(opts, port || Integer(env['PORT'], exception: false) || 4000, env) }
          end

          private

          def boot_server(opts, port, env)
            lc_provider = prepare_lifecycle(opts[:lifecycle])
            opts[:run_migrations].call
            opts[:setup_bonds].call
            opts[:post_bonds_setup]&.call
            app, @active_lifecycle = ExpressBuilder.build_app(opts, lc_provider)
            finalize_server(app, port, env)
          end

          def prepare_lifecycle(lc_opts)
            return nil if lc_opts && lc_opts[:disabled]

            @active_lifecycle&.uninstall
            @active_lifecycle = nil
            provider = Providers::Lifecycle::Express.provider
            ProcessLifecycle.provider = provider
            provider
          end

          def finalize_server(app, port, env)
            app.keep_alive_timeout = 65_000
            app.headers_timeout = 66_000
            drain_server_created_hooks(app)
            ExpressBuilder.attach_bonded_realtime(app)
            @active_lifecycle&.attach_server(app)
            app.on_listen { on_server_listening(port, env) }
            app.listen(port)
          end

          def on_server_listening(port, env)
            @active_lifecycle&.mark_ready
            Logger.info("Started #{env['NODE_ENV']} #{env['HTTPS'] ? 'HTTPS' : 'HTTP'} server on port #{port}.")
            Secrets.log_config_report(Secrets.build_config_report)
          rescue StandardError => e
            Logger.debug('boot config report failed', { error: e })
          end
        end
      end
    end
  end
end
