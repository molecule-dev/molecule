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
      # DI container, dynamic module, and exception filter types for server-default-nestjs.
      module NestjsDi
        MOLECULE_BOND_REGISTRY = :'molecule:bond:registry'
        MOLECULE_LIFECYCLE_PROVIDER = :'molecule:lifecycle:provider'

        # NestJS-compatible HTTP exception carrying status code and payload.
        class HttpException < StandardError
          attr_reader :status, :response

          def initialize(response, status)
            @response = response
            @status = status
            super(response.is_a?(String) ? response : "HttpException(#{status})")
          end

          alias get_status status
          alias get_response response
        end

        # Injectable service bridging NestJS DI with Molecule::Bond.
        class MoleculeBondService
          def registry = Bond

          def get(type, name = nil) = name.nil? ? Bond.get(type) : Bond.get(type, name)
          def require(type, name = nil) = name.nil? ? Bond.require(type) : Bond.require(type, name)
          def get_all(type) = Bond.get_all(type)
          def bonded?(type, name = nil) = name.nil? ? Bond.bonded?(type) : Bond.bonded?(type, name)
          alias is_bonded bonded?

          def bond(type, name_or_provider, provider = nil)
            provider.nil? ? Bond.bond(type, name_or_provider) : Bond.bond(type, name_or_provider, provider)
          end

          def unbond(type, name = nil) = name.nil? ? Bond.unbond(type) : Bond.unbond(type, name)
        end

        # Global NestJS dynamic module descriptor for Molecule bonds and lifecycle.
        module MoleculeModule
          module_function

          def for_root(**options)
            bond_providers = (options[:bonds] || []).map { |spec| Nestjs.create_bond_provider(spec) }
            lifecycle = options[:lifecycle]
            { module: self, global: true, imports: options[:imports] || [],
              controllers: options[:controllers] || [],
              providers: build_root_providers(bond_providers, lifecycle, options[:providers] || []),
              exports: build_root_exports(bond_providers, lifecycle, options[:exports] || []) }
          end

          def for_feature(bonds)
            bond_providers = bonds.map { |spec| Nestjs.create_bond_provider(spec) }
            { module: self, providers: bond_providers, exports: bond_providers.map { |p| p[:provide] } }
          end

          def build_root_providers(bond_providers, lifecycle, extra)
            list = [{ provide: MoleculeBondService, useValue: MoleculeBondService.new },
                    { provide: MOLECULE_BOND_REGISTRY, useValue: Bond }] + bond_providers + extra
            list << { provide: MOLECULE_LIFECYCLE_PROVIDER, useValue: lifecycle } if lifecycle
            list
          end

          def build_root_exports(bond_providers, lifecycle, extra)
            list = [MoleculeBondService, MOLECULE_BOND_REGISTRY] + bond_providers.map { |p| p[:provide] } + extra
            list << MOLECULE_LIFECYCLE_PROVIDER if lifecycle
            list
          end
        end

        # Global exception filter enforcing sanitized error responses for NestJS controllers.
        class MoleculeExceptionFilter
          def catch(exception, req, res)
            return handle_http_exception(exception, req, res) if exception.is_a?(HttpException)

            Nestjs.send_sanitized_error(exception, req, res)
          end

          private

          def handle_http_exception(exception, req, res)
            tagged = Nestjs.classify_tagged_error(exception.response)
            return Nestjs.send_sanitized_error(tagged, req, res) if tagged
            return send_client_exception(exception, res) if (400..499).cover?(exception.status)

            Nestjs.send_sanitized_error(exception, req, res)
          end

          def send_client_exception(exception, res)
            ServerErrors.strip_sensitive_headers(res)
            res.status(exception.status).json(client_body(exception))
          end

          def client_body(exception)
            payload = exception.response
            return payload if payload.is_a?(Hash)

            { error: payload.is_a?(String) ? payload : exception.message }
          end
        end

        # NestJS application facade exposing DI lookup, HTTP server, and inject().
        class Application
          attr_reader :http_app, :dynamic_module, :lifecycle

          def initialize(http_app:, dynamic_module:, lifecycle:)
            @http_app = http_app
            @dynamic_module = dynamic_module
            @lifecycle = lifecycle
            @providers = index_providers(dynamic_module[:providers])
          end

          def get(token)
            entry = @providers.fetch(token) { raise KeyError, "Unknown NestJS DI token: #{token.inspect}" }
            entry.key?(:useFactory) ? entry[:useFactory].call : entry[:useValue]
          end

          def http_server = @http_app
          alias get_http_server http_server

          def inject(**) = @http_app.inject(**)
          def listen(port = 0) = @http_app.listen(port)
          def close = @http_app.close

          private

          def index_providers(providers)
            providers.each_with_object({}) do |entry, map|
              map[entry[:provide]] = entry if entry.is_a?(Hash) && entry.key?(:provide)
            end
          end
        end

        # Builds the HTTP Express-compatible pipeline behind a NestJS server instance.
        module HttpBuilder
          module_function

          def build(lc_provider, mount, options, on_listen)
            filter = MoleculeExceptionFilter.new
            app = ServerApp.new(error_handler: ->(err, req, res) { filter.catch(err, req, res) },
                                client_address: options[:client_address], trust_proxy: options[:trust_proxy])
            app.disable('x-powered-by')
            wire_global(app, options.fetch(:production, false))
            handle = mount_lifecycle(app, lc_provider, options)
            wire_routes(app, handle, mount, options[:before_body_parser], on_listen)
            [app, handle]
          end

          def wire_global(app, production)
            app.use do |_req, res, next_fn|
              ServerErrors.apply_security_headers(res, production:)
              next_fn.call
            end
            app.use(MiddlewareBridge.adapt(Middleware::Cors.provider),
                    MiddlewareBridge.adapt(Middleware::Cookies.parser))
          end

          def mount_lifecycle(app, lc_provider, options)
            return nil unless lc_provider

            opts = (options[:lifecycle] || {}).merge(provider: lc_provider, wire_provider: false)
            Nestjs.install_nest_lifecycle(app, opts, production: options.fetch(:production, false))
          end

          def wire_routes(app, handle, mount, before_body_parser, on_listen)
            before_body_parser&.call(app)
            app.get('/health') { |_req, res, _nxt| res.json(status: 'ok', timestamp: Time.now.utc.iso8601(3)) }
            api = Nestjs.create_resource_router
            app.use(MiddlewareBridge.adapt(Middleware::Body.parser), prefix: '/api')
            app.route('/api', mount.call(api) || api)
            configure_hooks(app, handle, on_listen)
          end

          def configure_hooks(app, handle, on_listen)
            app.keep_alive_timeout = 65_000
            app.headers_timeout = 66_000
            app.on_listen { on_listen.call(app, handle) }
            app.on_close { handle&.uninstall }
          end
        end
      end

      # Ruby implementation of @molecule/api-server-default-nestjs.
      module Nestjs
        MOLECULE_BOND_REGISTRY = NestjsDi::MOLECULE_BOND_REGISTRY
        MOLECULE_LIFECYCLE_PROVIDER = NestjsDi::MOLECULE_LIFECYCLE_PROVIDER
        HttpException = NestjsDi::HttpException
        MoleculeBondService = NestjsDi::MoleculeBondService
        MoleculeModule = NestjsDi::MoleculeModule
        MoleculeExceptionFilter = NestjsDi::MoleculeExceptionFilter
        Application = NestjsDi::Application
        MISSING_BONDS = 'Wire the NestJS body parser, cookie parser, and CORS bonds before creating the server.'

        @server_created_hooks = []

        class << self
          def molecule_bond_token(category, name = nil)
            name.nil? ? "molecule:bond:#{category}" : "molecule:bond:#{category}:#{name}"
          end

          def create_bond_provider(spec)
            category, name, optional = parse_bond_spec(spec)
            { provide: molecule_bond_token(category, name),
              useFactory: -> { resolve_bond(category, name, optional) } }
          end

          def classify_tagged_error(error) = ServerErrors.classify_tagged_error(error, profile: :nestjs)

          def send_sanitized_error(error, req, res)
            ServerErrors.send_sanitized_error(error, req, res, source: :nestjs)
          end

          def create_nest_lifecycle_provider = ServerLifecycle::StandaloneProvider.new
          def create_resource_router(**_options) = ServerExchange::Router.new

          def register_server_created_hook(&block)
            @server_created_hooks << block if block
          end

          def register_server_created_hook_fn(hook) = @server_created_hooks << hook
          def reset_for_tests = @server_created_hooks.clear

          def install_nest_lifecycle(app, options = {}, production: false)
            provider = options[:provider] || create_nest_lifecycle_provider
            ProcessLifecycle.provider = provider unless options[:wire_provider] == false
            ServerLifecycle.mount_probes(app, provider)
            ServerLifecycle::Handle.new(server_label: 'NestJS', provider:,
                                        on_close: -> { app.close }, options:, production:)
          end

          def create_server(mount:, **options)
            lc_provider = prepare_lifecycle_provider(options[:lifecycle])
            options[:setup]&.call
            verify_middleware_bonds!
            http_app, handle = NestjsDi::HttpBuilder.build(lc_provider, mount, options, method(:on_nest_listen))
            di_opts = options.slice(:bonds, :imports, :controllers, :providers)
            mod = MoleculeModule.for_root(lifecycle: lc_provider, **di_opts)
            Application.new(http_app:, dynamic_module: mod, lifecycle: handle)
          end

          private

          def parse_bond_spec(spec)
            return [spec, nil, false] if spec.is_a?(String) || spec.is_a?(Symbol)

            [spec[:category], spec[:name], !spec[:optional].nil? && spec[:optional] != false]
          end

          def resolve_bond(category, name, optional)
            return name.nil? ? Bond.get(category) : Bond.get(category, name) if optional

            name.nil? ? Bond.require(category) : Bond.require(category, name)
          end

          def prepare_lifecycle_provider(lifecycle)
            return nil if lifecycle && lifecycle[:disabled]

            provider = (lifecycle && lifecycle[:provider]) || create_nest_lifecycle_provider
            ProcessLifecycle.provider = provider
            provider
          end

          def verify_middleware_bonds!
            return if Middleware::Body.parser? && Middleware::Cookies.parser? && Middleware::Cors.provider?

            raise MISSING_BONDS
          end

          def on_nest_listen(app, handle)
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
