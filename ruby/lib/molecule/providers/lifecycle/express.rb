# frozen_string_literal: true

require_relative '../../process_lifecycle'
require_relative 'provider'
require_relative 'shutdown'

module Molecule
  module Providers
    module Lifecycle
      # Handle returned by install_express_lifecycle.
      class ExpressHandle
        attr_reader :provider, :middleware

        def initialize(provider:, middleware:, shutdown_options:)
          @provider = provider
          @middleware = middleware
          @shutdown_options = shutdown_options
          @shutdown = nil
        end

        def mark_ready = @provider.mark_ready

        def attach_server(server)
          @shutdown&.uninstall
          @shutdown = GracefulShutdown.new(server:, provider: @provider, **@shutdown_options)
          nil
        end

        def stop(signal = 'SIGTERM') = @shutdown&.stop(signal)

        def uninstall
          @shutdown&.uninstall
          nil
        end
      end

      # HTTP probe responders and request tracking middleware for Express lifecycle.
      module ExpressHttp
        PROBE_PATHS = ['/health/live', '/health/ready'].freeze

        module_function

        def apply_draining_headers(lifecycle_provider, res, headers = nil)
          return unless lifecycle_provider.is_draining

          (headers || {}).each { |name, value| res.set_header(name, value) }
          res.set_header('Connection', 'close')
        end

        def track_request(lifecycle_provider, res, next_fn)
          release = lifecycle_provider.begin_request
          done = once_callback(release)
          res.once('finish', &done) if res.respond_to?(:once)
          res.once('close', &done) if res.respond_to?(:once)
          apply_draining_headers(lifecycle_provider, res)
          next_fn.call
        end

        def once_callback(release)
          released = false
          lambda do
            return if released

            released = true
            release.call
          end
        end

        def respond_live(lifecycle_provider, res)
          report = lifecycle_provider.is_live
          body = { status: report[:live] ? 'live' : 'not_live',
                   uptimeMs: report[:uptimeMs], checks: report[:checks] }
          res.set_header('Cache-Control', 'no-store')
          res.status(report[:live] ? 200 : 503).json(body)
        end

        def respond_ready(lifecycle_provider, req, res, draining_headers_fn)
          report = lifecycle_provider.is_ready
          status = report[:ready] ? 'ready' : ready_unhealthy_label(report)
          body = { status:, state: report[:state], warm: report[:warm],
                   inFlightRequests: report[:inFlightRequests], checks: report[:checks] }
          res.set_header('Cache-Control', 'no-store')
          apply_draining_headers(lifecycle_provider, res, draining_headers_fn&.call(req)) if report[:draining]
          res.status(report[:ready] ? 200 : 503).json(body)
        end

        def ready_unhealthy_label(report) = report[:draining] ? 'draining' : 'not_ready'
      end

      # Express integration for @molecule/api-process-lifecycle-express.
      module Express
        DEFAULT_WARMUP_TIMEOUT_MS = WarmupGate::DEFAULT_WARMUP_TIMEOUT_MS
        DEFAULT_CONSECUTIVE_READY_PASSES = WarmupGate::DEFAULT_CONSECUTIVE_READY_PASSES

        @provider = nil

        class << self
          def provider = @provider ||= create_process_lifecycle_provider
          def reset_default_provider_for_tests = @provider = nil
          def create_process_lifecycle_provider(**) = Provider.new(**)
          def create_warmup_gate(**) = WarmupGate.new(**)
          def install_graceful_shutdown(**) = GracefulShutdown.new(**)

          def resolve_lifecycle_number(key, fallback, env: ENV)
            ShutdownConfig.resolve_lifecycle_number(key, fallback, env:)
          end

          def read_lifecycle_number(key, env: ENV) = ShutdownConfig.read_lifecycle_number(key, env:)
          def resolve_healthcheck_declaration(env: ENV) = ShutdownConfig.resolve_healthcheck_declaration(env:)
          def derived_flip_wait_ms(declaration) = ShutdownConfig.derived_flip_wait_ms(declaration)
          def resolve_flip_wait_ms(**) = ShutdownConfig.resolve_flip_wait_ms(**)
          def check_healthcheck_consistency(**) = ShutdownConfig.check_healthcheck_consistency(**)

          def apply_draining_response_headers(lifecycle_provider, res, headers = nil)
            ExpressHttp.apply_draining_headers(lifecycle_provider, res, headers)
          end

          def create_drain_header_middleware(lifecycle_provider)
            lambda do |_req, res, next_fn|
              ExpressHttp.apply_draining_headers(lifecycle_provider, res)
              next_fn.call
            end
          end

          def create_lifecycle_middleware(lifecycle_provider)
            lambda do |req, res, next_fn|
              if ExpressHttp::PROBE_PATHS.include?(req.path)
                ExpressHttp.apply_draining_headers(lifecycle_provider, res)
                next next_fn.call
              end
              ExpressHttp.track_request(lifecycle_provider, res, next_fn)
            end
          end

          def mount_lifecycle_routes(app, lifecycle_provider, draining_response_headers: nil)
            app.get('/health/live') { |_req, res, _next = nil| ExpressHttp.respond_live(lifecycle_provider, res) }
            app.get('/health/ready') do |req, res, _next = nil|
              ExpressHttp.respond_ready(lifecycle_provider, req, res, draining_response_headers)
            end
          end

          def install_express_lifecycle(app:, **options)
            active = options[:provider] || provider
            ProcessLifecycle.provider = active unless options[:wire_provider] == false
            middleware = create_lifecycle_middleware(active)
            app.use(middleware)
            mount_routes_if_enabled(app, active, options)
            build_handle(active, middleware, options)
          end

          private

          def mount_routes_if_enabled(app, active, options)
            return if options[:mount_routes] == false

            mount_lifecycle_routes(app, active, draining_response_headers: options[:draining_response_headers])
          end

          def build_handle(active, middleware, options)
            shutdown_opts = options.except(:provider, :mount_routes, :wire_provider,
                                           :draining_response_headers, :server)
            handle = ExpressHandle.new(provider: active, middleware:, shutdown_options: shutdown_opts)
            handle.attach_server(options[:server]) if options[:server]
            handle
          end
        end
      end
    end
  end
end
