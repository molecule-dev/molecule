# frozen_string_literal: true

require 'time'
require_relative '../middleware/body'
require_relative '../middleware/cookies'
require_relative '../middleware/cors'
require_relative 'server_app'
require_relative 'server_errors'

module Molecule
  module Infrastructure
    module ServerDefault
      # Ruby implementation of @molecule/api-server-default-hono.
      module Hono
        MISSING_BONDS = 'Wire the Hono body parser, cookie parser, and CORS bonds before creating the server.'

        class << self
          def create_resource_router(**_options)
            ServerExchange::Router.new
          end

          def sanitized_error(error, req, res)
            ServerErrors.send_sanitized_error(error, req, res, source: :hono)
          end

          def create_server(mount:, setup: nil, before_body_parser: nil, production: false, client_address: nil)
            setup&.call
            verify_middleware_bonds!
            app = build_root_app(production:, client_address:)
            mount_middleware(app, before_body_parser)
            mount_api_and_health(app, mount)
            app
          end

          private

          def verify_middleware_bonds!
            return if Middleware::Body.parser? && Middleware::Cookies.parser? && Middleware::Cors.provider?

            raise MISSING_BONDS
          end

          def build_root_app(production:, client_address:)
            app = ServerApp.new(
              error_handler: ->(err, req, res) { sanitized_error(err, req, res) },
              client_address:
            )
            app.use do |_req, res, next_fn|
              ServerErrors.apply_security_headers(res, production:)
              next_fn.call
            end
            app
          end

          def mount_middleware(app, before_body_parser)
            body_mw = MiddlewareBridge.adapt(Middleware::Body.parser)
            cookie_mw = MiddlewareBridge.adapt(Middleware::Cookies.parser)
            cors_mw = MiddlewareBridge.adapt(Middleware::Cors.provider)
            if before_body_parser
              app.use(cors_mw, cookie_mw)
              before_body_parser.call(app)
              app.use(body_mw)
            else
              app.use(body_mw, cookie_mw, cors_mw)
            end
          end

          def mount_api_and_health(app, mount_fn)
            api = create_resource_router
            mounted = mount_fn.call(api) || api
            app.route('/api', mounted)
            app.get('/health') { |_req, res, _nxt| res.json(status: 'ok', timestamp: Time.now.utc.iso8601(3)) }
          end
        end
      end
    end
  end
end
