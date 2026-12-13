# frozen_string_literal: true

require_relative '../analytics'
require_relative '../bond'
require_relative '../config'
require_relative '../core/error_tracking'
require_relative '../core/two_factor'
require_relative '../database'
require_relative '../emails'
require_relative '../jwt'
require_relative '../middleware/body'
require_relative '../middleware/cookies'
require_relative '../middleware/cors'
require_relative '../password'
require_relative '../providers/capture'
require_relative '../providers/config_env'
require_relative '../providers/console'
require_relative '../providers/email'
require_relative '../providers/environment'
require_relative '../providers/jwt/json_web_token'
require_relative '../providers/memory_cache'
require_relative '../providers/passwords'
require_relative '../providers/payments_capture'
require_relative '../providers/queue'
require_relative '../providers/rate_limits'
require_relative '../providers/totp'
require_relative '../rate_limit'
require_relative '../secrets'
require_relative 'server_default_express'

module Molecule
  module Infrastructure
    module BondsDefault
      # Lazy proxy building an AI provider on first method call (matching setupAiOpenai).
      class LazyProviderProxy
        def initialize(&builder)
          @builder = builder
          @instance = nil
        end

        def instance = @instance ||= @builder.call
        def method_missing(name, ...) = instance.public_send(name, ...)
        def respond_to_missing?(name, include_private = false) = instance.respond_to?(name, include_private)
      end

      # Development-fallback bond wirings that degrade to zero-credential local siblings outside production.
      module ExpressFallbacks
        def dev_fallback_allowed?(env: ENV) = env['NODE_ENV'] != 'production'

        def log_dev_fallback(category, missing, fallback)
          Bond.logger.info(
            "bonds: #{missing} not set — wiring #{fallback} for #{category} " \
            '(zero-credential development default; the boot config report lists what production needs)'
          )
        end

        def non_prod_default_model(env_var, cheap_model, env: ENV)
          explicit = env[env_var]
          return explicit unless explicit.to_s.empty?

          env['NODE_ENV'] == 'production' ? nil : cheap_model
        end

        def setup_emails_mailgun(mailgun_provider: nil, env: ENV)
          if dev_fallback_allowed?(env:) && (env['MAILGUN_API_KEY'].to_s.empty? || env['MAILGUN_DOMAIN'].to_s.empty?)
            log_dev_fallback('emails', 'MAILGUN_API_KEY/MAILGUN_DOMAIN', '@molecule/api-emails-capture')
            return Emails.transport = Providers::Capture.new
          end
          Emails.transport = mailgun_provider || Providers::Mailgun.new
        end

        def setup_search_meilisearch(meilisearch_provider:, postgres_provider:, env: ENV)
          if dev_fallback_allowed?(env:) && env['MEILISEARCH_URL'].to_s.empty?
            log_dev_fallback('search', 'MEILISEARCH_URL', '@molecule/api-search-postgres')
            return Bond.bond('search', postgres_provider)
          end
          Bond.bond('search', meilisearch_provider)
        end

        def setup_uploads_s3(s3_provider:, filesystem_provider:, env: ENV)
          missing = %w[AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_S3_BUCKET].any? { |k| env[k].to_s.empty? }
          if dev_fallback_allowed?(env:) && missing
            log_dev_fallback('uploads', 'AWS_* / AWS_S3_BUCKET', '@molecule/api-uploads-filesystem')
            return Bond.bond('uploads', filesystem_provider)
          end
          Bond.bond('uploads', s3_provider)
        end

        def setup_cache_redis(redis_provider:, env: ENV)
          if dev_fallback_allowed?(env:) && env['REDIS_URL'].to_s.empty?
            log_dev_fallback('cache', 'REDIS_URL', '@molecule/api-cache-memory')
            return Bond.bond('cache', Providers::MemoryCache.new)
          end
          Bond.bond('cache', redis_provider)
        end

        def setup_queue_redis(redis_provider:, env: ENV)
          if dev_fallback_allowed?(env:) && env['REDIS_URL'].to_s.empty?
            log_dev_fallback('queue', 'REDIS_URL', '@molecule/api-queue-memory')
            return Bond.bond('queue', Providers::MemoryQueue.new)
          end
          Bond.bond('queue', redis_provider)
        end

        def setup_push_notifications_web_push(web_push_provider:, capture_provider:, env: ENV)
          missing = env['VAPID_PUBLIC_KEY'].to_s.empty? || env['VAPID_PRIVATE_KEY'].to_s.empty?
          if dev_fallback_allowed?(env:) && missing
            log_dev_fallback('push-notifications', 'VAPID_*', '@molecule/api-push-capture')
            return Bond.bond('push-notifications', capture_provider)
          end
          Bond.bond('push-notifications', web_push_provider)
        end

        def setup_geolocation_mapbox(mapbox_provider:, nominatim_provider:, env: ENV)
          if dev_fallback_allowed?(env:) && env['MAPBOX_ACCESS_TOKEN'].to_s.empty?
            log_dev_fallback('geolocation', 'MAPBOX_ACCESS_TOKEN', '@molecule/api-geolocation-nominatim')
            return Bond.bond('geolocation', nominatim_provider)
          end
          Bond.bond('geolocation', mapbox_provider)
        end

        def setup_geolocation_google(google_provider:, nominatim_provider:, env: ENV)
          if dev_fallback_allowed?(env:) && env['GOOGLE_MAPS_API_KEY'].to_s.empty?
            log_dev_fallback('geolocation', 'GOOGLE_MAPS_API_KEY', '@molecule/api-geolocation-nominatim')
            return Bond.bond('geolocation', nominatim_provider)
          end
          Bond.bond('geolocation', google_provider)
        end
      end

      # Default Express bond wiring functions matching @molecule/api-bonds-default-express/src/setup.ts.
      module ExpressSetup
        include ExpressFallbacks
        extend ExpressFallbacks

        NOOP_ANALYTICS = Object.new.tap do |obj|
          obj.define_singleton_method(:identify) { |*| nil }
          obj.define_singleton_method(:track) { |*| nil }
          obj.define_singleton_method(:page) { |*| nil }
        end

        module_function

        def setup_config_env(env: ENV) = Config.provider = Providers::ConfigEnv.new(env)
        def setup_jwt_jsonwebtoken = Jwt.provider = Providers::JsonWebToken.new
        def setup_password_bcrypt = Password.provider = Passwords.new
        def setup_secrets_env = Secrets.provider = Providers::Environment.new
        def setup_two_factor_otplib = TwoFactor.provider = Providers::Totp.new
        def setup_emails_capture = Emails.transport = Providers::Capture.new
        def setup_payments_capture = Bond.bond('payments', 'stripe', PaymentsCapture.new)
        def setup_queue_memory = Bond.bond('queue', Providers::MemoryQueue.new)
        def setup_rate_limit_memory = RateLimit.provider = Providers::MemoryRateLimit.new
        def setup_error_tracking_console = ErrorTracking.provider = Providers::ConsoleErrors.new
        def setup_api_analytics_default = Analytics.provider = NOOP_ANALYTICS

        def setup_database_postgresql(pool:, store:)
          Database.pool = pool
          Database.store = store
        end

        def setup_middleware_body_parser_express
          Middleware::Body.parser = Middleware::Body::Parser.new(profile: :express, global: true)
          Middleware::Body.json_factory = ->(**opts) { Middleware::Body::Parser.new(profile: :express, global: false, **opts) }
          Middleware::Body.upload_factory = ->(**opts) { Middleware::Body::Multipart.new(**opts) }
        end

        def setup_middleware_cookie_parser_express(secret = nil)
          Middleware::Cookies.parser = Middleware::Cookies::Parser.new(secret, profile: :express)
          Middleware::Cookies.factory = ->(sec = nil, **opts) { Middleware::Cookies::Parser.new(sec, profile: :express, **opts) }
        end

        def setup_middleware_cors_express(env: ENV)
          Middleware::Cors.provider = Middleware::Cors::Policy.new(profile: :express, **Middleware::Cors.defaults(env))
          Middleware::Cors.factory = ->(**opts) { Middleware::Cors::Policy.new(profile: :express, **opts) }
        end

        def setup_realtime(provider)
          Bond.bond('realtime', provider)
          ServerDefault::Express.register_server_created_hook do |server|
            provider.attach_http_server(server) if provider.respond_to?(:attach_http_server)
          end
          provider
        end

        def setup_ai_anthropic(provider)
          Bond.bond('ai', 'anthropic', provider)
          Bond.bond('ai', provider) unless Bond.bonded?('ai')
        end

        def setup_ai_openai(env: ENV, &create_provider)
          options = { defaultModel: non_prod_default_model('OPENAI_TEXT_MODEL', 'gpt-4o-mini', env:) }
          proxy = LazyProviderProxy.new { create_provider.call(options) }
          Bond.bond('ai', 'openai', proxy)
          Bond.bond('ai', proxy) unless Bond.bonded?('ai')
          proxy
        end
      end
    end
  end
end
