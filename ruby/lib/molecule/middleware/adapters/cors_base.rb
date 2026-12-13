# frozen_string_literal: true

require_relative '../cors'

module Molecule
  class Middleware
    module Adapters
      # Shared strict CORS middleware factory for Fastify and NestJS bonds.
      module CorsBase
        module_function

        def cors_factory(**options)
          if options[:credentials] && ['*', nil, true].include?(options[:origin])
            raise ArgumentError, 'Credentialed CORS requires an explicit origin allowlist.'
          end

          Handler.new(Cors::Policy.new(profile: :hono, **options), options)
        end

        def create_lazy_provider(env_source: -> { ENV })
          cached = nil
          lambda do |req, res, next_fn|
            cached ||= cors_factory(**Cors.defaults(env_source.call))
            cached.call(req, res, next_fn)
          end
        end

        # Adapts Molecule::Middleware::Cors::Policy to Molecule (req, res, next) middleware.
        class Handler
          def initialize(policy, options)
            @policy = policy
            @preflight_continue = options[:preflightContinue]
          end

          def call(req, res, next_fn)
            env = build_env(req)
            return handle_preflight(env, res, next_fn) if env['REQUEST_METHOD'] == 'OPTIONS' && !@preflight_continue

            apply_regular(env, res, next_fn)
          end

          private

          def build_env(req)
            headers = req.headers || {}
            { 'HTTP_ORIGIN' => headers['origin'],
              'REQUEST_METHOD' => (req.method || 'GET').to_s.upcase,
              'HTTP_ACCESS_CONTROL_REQUEST_HEADERS' => headers['access-control-request-headers'] }
          end

          def handle_preflight(env, res, next_fn)
            continued = false
            status, headers, = @policy.call(env) do
              continued = true
              [200, {}, []]
            end
            return next_fn.call if continued

            apply_headers(res, headers)
            res.status(status).end
          end

          def apply_regular(env, res, next_fn)
            existing_vary = res.respond_to?(:get_header) ? res.get_header('vary') : nil
            base = existing_vary ? { 'vary' => existing_vary } : {}
            _, headers, = @policy.call(env) { [200, base, []] }
            apply_headers(res, headers)
            next_fn.call
          end

          def apply_headers(res, headers)
            headers.each { |name, value| res.set_header(name, value) }
          end
        end
      end
    end
  end
end
