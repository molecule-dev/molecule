# frozen_string_literal: true

require 'uri'

module Molecule
  # Payment status and server-controlled checkout and portal redirects.
  module Payments
    DEFAULT_PLAN_UPDATED_PATH = '/plan-updated'

    module_function

    def active_status?(status)
      %w[active trialing].include?(status)
    end

    def config_not_configured_error?(error)
      if error.is_a?(Hash)
        error = error.transform_keys(&:to_s)
        error['errorKey'] == 'config.notConfigured' && error['statusCode'].is_a?(Numeric)
      else
        error.respond_to?(:error_key) && error.respond_to?(:status_code) &&
          error.error_key == 'config.notConfigured' && error.status_code.is_a?(Numeric)
      end
    end

    def resolve_app_origin(env: ENV)
      origin = env.values_at('APP_ORIGIN', 'ORIGIN').find { |value| !value.to_s.empty? }
      port = Float(env['PORT'], exception: false)
      port = 4000 if !port || port.zero?
      fallback = "http://localhost:#{(port - 1000).to_s.delete_suffix('.0')}"
      { appOrigin: (origin || fallback).sub(%r{/+\z}, ''), usingFallbackOrigin: !origin }
    end

    def path(value, default = '')
      return default if value.to_s.empty?

      value.start_with?('/') ? value : "/#{value}"
    end
    private_class_method :path

    def resolve_checkout_redirect_urls(provider:, session_id_token: nil, env: ENV)
      result = resolve_app_origin(env: env)
      origin = result.fetch(:appOrigin)
      plan = path(env['PAYMENTS_PLAN_UPDATED_PATH'], DEFAULT_PLAN_UPDATED_PATH)
      encoded = URI::DEFAULT_PARSER.escape(provider, /[^a-zA-Z0-9_.!~*'()-]/)
      query = "?provider=#{encoded}"
      query += "&sessionId=#{session_id_token}" unless session_id_token.to_s.empty?
      result.merge(successUrl: "#{origin}#{plan}#{query}",
                   cancelUrl: origin + path(env['PAYMENTS_CHECKOUT_CANCEL_PATH']))
    end

    def resolve_billing_portal_return_url(requested = nil, env: ENV)
      safe = requested.is_a?(String) && requested.start_with?('/') &&
             !requested.start_with?('//') && !requested.include?('\\')
      resolve_app_origin(env: env).fetch(:appOrigin) + (safe ? requested : path(env['PAYMENTS_BILLING_RETURN_PATH']))
    end
  end
end
