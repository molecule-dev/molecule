# frozen_string_literal: true

require_relative '../bond'
require_relative '../config'
require_relative '../database'
require_relative '../emails'
require_relative '../jwt'
require_relative '../middleware/adapters/fastify'
require_relative '../middleware/adapters/nestjs'
require_relative '../middleware/body'
require_relative '../middleware/cookies'
require_relative '../middleware/cors'
require_relative '../password'
require_relative '../providers/capture'
require_relative '../providers/config_env'
require_relative '../providers/jwt/web_crypto'
require_relative '../providers/passwords'
require_relative '../providers/rate_limits'
require_relative '../rate_limit'

module Molecule
  module Infrastructure
    module BondsDefault
      # Shared default bond wiring for Hono, Fastify, and NestJS runtimes.
      module PortableSetup
        DEFAULT_DEVICE_SERVICE = Object.new.freeze

        module_function

        def setup(runtime_label:, env:, **options, &wire_middleware)
          validate_inputs!(runtime_label, env, options[:pool], options[:store])
          jwt = Providers::WebCryptoJwt.new(secret: env['JWT_HMAC_SECRET'])
          wire_core_bonds(env, jwt, options)
          wire_middleware.call(env)
          nil
        end

        def validate_inputs!(runtime_label, env, pool, store)
          raise ArgumentError, 'Provide the database pool and store together.' if pool.nil? != store.nil?
          return unless env['JWT_HMAC_SECRET'].to_s.empty?

          raise ArgumentError, "JWT_HMAC_SECRET is required for the #{runtime_label} API."
        end

        def wire_core_bonds(env, jwt, options)
          Config.provider = Providers::ConfigEnv.new(env.dup)
          wire_database(options[:pool], options[:store])
          wire_auth_and_delivery(jwt, options)
        end

        def wire_auth_and_delivery(jwt, options)
          Jwt.async_provider = jwt
          Password.provider = Scrypt.new
          RateLimit.provider = options[:rate_limit] || Providers::MemoryRateLimit.new
          Emails.transport = options[:email] || Providers::Capture.new
          Bond.bond('device', options[:device_service] || DEFAULT_DEVICE_SERVICE)
        end

        def wire_database(pool, store)
          return unless pool && store

          Database.pool = pool
          Database.store = store
        end

        def wire_adapter_middleware(env, adapter_namespace)
          wire_adapter_body(adapter_namespace::BodyParser)
          wire_adapter_cookies(adapter_namespace::CookieParser, env['SESSION_SECRET'])
          wire_adapter_cors(adapter_namespace::Cors, env)
        end

        def wire_adapter_body(body_parser)
          Middleware::Body.parser = body_parser.provider
          Middleware::Body.json_factory = ->(**opts) { body_parser.json_parser_factory(**opts) }
          Middleware::Body.upload_factory = ->(**opts) { body_parser.upload_parser_factory(**opts) }
        end

        def wire_adapter_cookies(cookie_parser, secret)
          Middleware::Cookies.parser = cookie_parser.cookie_parser_factory(secret)
          Middleware::Cookies.factory = ->(sec = nil, **opts) { cookie_parser.cookie_parser_factory(sec, **opts) }
        end

        def wire_adapter_cors(cors, env)
          Middleware::Cors.provider = cors.cors_factory(**Middleware::Cors.defaults(env))
          Middleware::Cors.factory = ->(**opts) { cors.cors_factory(**opts) }
        end

        def mount_default_routes(router, verify_middleware: nil, user_routes: nil, device_routes: nil)
          router.use(verify_middleware) if verify_middleware
          device_routes&.call(router)
          user_routes&.call(router)
          router
        end
      end

      # Ruby implementation of @molecule/api-bonds-default-hono.
      module Hono
        module_function

        def setup_default_bonds(env:, **)
          PortableSetup.setup(runtime_label: 'Hono', env:, **) { |cfg| wire_hono_middleware(cfg) }
        end

        def wire_hono_middleware(env)
          wire_hono_body
          wire_hono_cookies(env['SESSION_SECRET'])
          wire_hono_cors(env)
        end

        def wire_hono_body
          Middleware::Body.parser = Middleware::Body::Parser.new(profile: :hono, global: true)
          Middleware::Body.json_factory = ->(**opts) { Middleware::Body::Parser.new(profile: :hono, global: false, **opts) }
        end

        def wire_hono_cookies(secret)
          Middleware::Cookies.parser = Middleware::Cookies::Parser.new(secret, profile: :hono)
          Middleware::Cookies.factory = ->(sec = nil, **opts) { Middleware::Cookies::Parser.new(sec, profile: :hono, **opts) }
        end

        def wire_hono_cors(env)
          Middleware::Cors.provider = Middleware::Cors::Policy.new(profile: :hono, **Middleware::Cors.defaults(env))
          Middleware::Cors.factory = ->(**opts) { Middleware::Cors::Policy.new(profile: :hono, **opts) }
        end

        def mount_default_routes(router, **) = PortableSetup.mount_default_routes(router, **)
      end

      # Ruby implementation of @molecule/api-bonds-default-fastify.
      module Fastify
        module_function

        def setup_default_bonds(env:, **)
          PortableSetup.setup(runtime_label: 'Fastify', env:, **) do |cfg|
            PortableSetup.wire_adapter_middleware(cfg, Middleware::Adapters::Fastify)
          end
        end

        def mount_default_routes(router, **) = PortableSetup.mount_default_routes(router, **)
      end

      # Ruby implementation of @molecule/api-bonds-default-nestjs.
      module Nestjs
        module_function

        def setup_default_bonds(env:, **)
          PortableSetup.setup(runtime_label: 'NestJS', env:, **) do |cfg|
            PortableSetup.wire_adapter_middleware(cfg, Middleware::Adapters::Nestjs)
          end
        end

        def mount_default_routes(router, **) = PortableSetup.mount_default_routes(router, **)
      end
    end
  end
end
