# frozen_string_literal: true

require_relative '../bond'
require_relative '../i18n'
require_relative 'resource_schema'

module Molecule
  module Infrastructure
    module Resource
      # Route helpers, tagged error responder, and per-route rate limiter.
      module RouteHelpers
        DEFAULT_MAX_LIST_LIMIT = 100
        INT_PREFIX = /\A\s*([+-]?\d+)/

        module_function

        def get_user_id(res)
          locals = res.locals || {}
          session = locals[:session] || locals['session']
          return nil unless session.is_a?(Hash)

          uid = session[:userId] || session['userId']
          uid.is_a?(String) && !uid.empty? ? uid : nil
        end

        def require_user(res)
          id = get_user_id(res)
          return id if id

          res.status(401).json({ error: I18n.t('resource.error.unauthorized', default: 'Unauthorized.') })
          nil
        end

        def authenticate_resource_route
          lambda do |_req, res, next_fn|
            next send_unauthorized(res) unless get_user_id(res)

            next_fn.call
          end
        end

        def get_param_id(req, name = 'id')
          params = req.params || {}
          value = params.key?(name) ? params[name] : params[name.to_sym]
          value.is_a?(Array) ? value.first : value
        end

        def query_string(value)
          return nil unless value.is_a?(String)

          trimmed = value.strip
          trimmed.empty? ? nil : trimmed
        end

        def query_limit(value, max = DEFAULT_MAX_LIST_LIMIT)
          parse_int(value)&.clamp(1, max)
        end

        def query_offset(value)
          parsed = parse_int(value)
          parsed ? [0, parsed].max : nil
        end

        def parse_int(value)
          match = INT_PREFIX.match(value.to_s)
          match ? match[1].to_i : nil
        end

        def send_error(res, status, key, fallback)
          res.status(status).json({ error: I18n.t(key, default: fallback), errorKey: key })
        end

        def send_unauthorized(res) = send_error(res, 401, 'resource.error.unauthorized', 'Unauthorized.')

        def send_not_found(res, key = 'resource.error.notFound', fallback = 'Not found.')
          send_error(res, 404, key, fallback)
        end

        def send_forbidden(res, key = 'resource.error.forbidden', fallback = 'Forbidden.')
          send_error(res, 403, key, fallback)
        end

        def send_validation_error(res, key, issues)
          text = issues.map do |issue|
            path = Array(issue[:path] || issue['path']).join('.')
            "#{path}: #{issue[:message] || issue['message']}"
          end.join(', ')
          res.status(400).json({ error: text, errorKey: key })
        end

        def send_server_error(res, key, message, error, context = nil)
          Bond.logger.error(message, (context || {}).merge(error:))
          send_error(res, 500, key, message)
        end

        def respond_error(res, error, fallback)
          tagged = extract_tagged_error(error, fallback)
          return respond_tagged(res, tagged) if tagged

          Bond.logger.error(fallback[:message], { error: })
          res.status(fallback[:status]).json({ error: fallback[:message], errorKey: fallback[:errorKey] })
        end

        def respond_tagged(res, tagged)
          Bond.logger.warn(tagged[:message], { errorKey: tagged[:errorKey] })
          res.status(tagged[:statusCode]).json({ error: tagged[:message], errorKey: tagged[:errorKey] })
        end

        def extract_tagged_error(error, fallback)
          status, key, msg = tagged_fields(error)
          return nil unless status.is_a?(Numeric) && key.is_a?(String)

          { statusCode: status, errorKey: key, message: msg.is_a?(String) ? msg : fallback[:message] }
        end

        def tagged_fields(error)
          return hash_tagged_fields(error) if error.is_a?(Hash)
          return nil unless error.respond_to?(:status_code) && error.respond_to?(:error_key)

          [error.status_code, error.error_key, error.respond_to?(:message) ? error.message : nil]
        end

        def hash_tagged_fields(hash)
          [hash[:statusCode] || hash['statusCode'], hash[:errorKey] || hash['errorKey'],
           hash[:message] || hash['message']]
        end
      end

      # Per-route rate-limiting middleware backed by the bonded rate-limit provider.
      class RouteRateLimiter
        def initialize(scope, actor = nil, limits = nil)
          @scope = scope
          @actor = actor
          @limits = limits
          @warned = false
        end

        def call(req, res, next_fn)
          limiter = Bond.get('rate-limit')
          return warn_missing(next_fn) unless limiter

          result = consume_bucket(limiter, bucket_key(req, res))
          return next_fn.call unless result

          apply_headers(res, result.transform_keys(&:to_sym), next_fn)
        end

        private

        def warn_missing(next_fn)
          unless @warned
            Bond.logger.warn('Rate-limit provider is unavailable for resource route', { scope: @scope })
            @warned = true
          end
          next_fn.call
        end

        def bucket_key(req, res)
          actor_id = @actor&.call(res)
          client = actor_id && !actor_id.empty? ? "actor:#{actor_id}" : "ip:#{req.ip || 'unknown'}"
          "resource:#{@scope}:#{client}"
        end

        def consume_bucket(limiter, key)
          limiter.consume(*consume_args(key))
        rescue StandardError => e
          Bond.logger.error('Rate limit could not be checked for resource route', { scope: @scope, error: e })
          nil
        end

        def consume_args(key)
          return [key] unless @limits

          opts = consume_options
          cost = @limits[:cost]
          return [key] if cost.nil? && opts.empty?
          return [key, cost || 1, opts] unless opts.empty?

          [key, cost]
        end

        def consume_options
          opts = {}
          opts[:windowMs] = @limits[:windowMs] unless @limits[:windowMs].nil?
          opts[:max] = @limits[:max] unless @limits[:max].nil?
          opts
        end

        def apply_headers(res, result, next_fn)
          set_quota_headers(res, result)
          return next_fn.call if result[:allowed]

          res.set_header('Retry-After', (result[:retryAfter] || 1).to_s)
          RouteHelpers.send_error(res, 429, 'rateLimit.error.tooManyRequests',
                                  'Too many requests. Please try again later.')
        end

        def set_quota_headers(res, result)
          res.set_header('RateLimit-Limit', result[:total].to_s)
          res.set_header('RateLimit-Remaining', result[:remaining].to_s)
          res.set_header('RateLimit-Reset', result[:resetAt].to_f.ceil.to_s)
        end
      end
    end
  end
end
