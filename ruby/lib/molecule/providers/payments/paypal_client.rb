# frozen_string_literal: true

require 'base64'
require 'json'
require 'time'
require 'uri'
require_relative '../../bond'
require_relative '../../http'
require_relative '../../secrets'

module Molecule
  module Providers
    module Payments
      # Error returned by the PayPal REST API carrying HTTP status and debug_id.
      class PayPalApiError < StandardError
        attr_reader :status, :paypal_name, :debug_id

        def initialize(status, message, name: nil, debug_id: nil)
          @status = status
          @paypal_name = name
          @debug_id = debug_id
          super(message)
        end
      end

      # PayPal OAuth2 client-credentials transport and status normalization.
      module PayPalTransport
        DEFAULT_BASE_URL = 'https://api-m.sandbox.paypal.com'
        STATUS_MAP = {
          'APPROVAL_PENDING' => 'pending', 'APPROVED' => 'pending', 'ACTIVE' => 'active',
          'SUSPENDED' => 'past_due', 'CANCELLED' => 'canceled', 'EXPIRED' => 'expired'
        }.freeze

        def base_url
          configured = ENV.fetch('PAYPAL_BASE_URL', nil)
          (configured.to_s.empty? ? DEFAULT_BASE_URL : configured).sub(%r{/+\z}, '')
        end

        def access_token
          client_id = require_paypal_secret('PAYPAL_CLIENT_ID', 'payments')
          secret = require_paypal_secret('PAYPAL_CLIENT_SECRET', 'payments')
          cache_key = "#{base_url}:#{client_id}"
          return @cached_token[:token] if token_fresh?(cache_key)

          fetch_oauth_token(client_id, secret, cache_key)
        end

        def normalize_subscription_status(raw_status)
          STATUS_MAP.fetch(raw_status.to_s, 'unknown')
        end

        def normalize_subscription(subscription, plan = nil)
          active = subscription[:status] == 'ACTIVE'
          { provider: 'paypal', subscriptionId: subscription[:id],
            productId: plan&.dig(:product_id) || subscription[:plan_id],
            status: normalize_subscription_status(subscription[:status]), isActive: active,
            willRenew: active, **subscription_timestamps(subscription), rawData: subscription.dup }.compact
        end

        def subscription_timestamps(subscription)
          start = subscription[:status_update_time] || subscription[:create_time]
          canceled = subscription[:status] == 'CANCELLED' ? subscription[:status_update_time] : nil
          { currentPeriodStart: parse_ms(start),
            currentPeriodEnd: parse_ms(subscription.dig(:billing_info, :next_billing_time)),
            canceledAt: parse_ms(canceled) }
        end

        private

        def require_paypal_secret(key, capability)
          value = ENV.fetch(key, nil)
          return value unless value.to_s.empty?

          Secrets.register_package('@molecule/api-payments-paypal')
          raise Secrets.config_not_configured_error(key, capability)
        end

        def token_fresh?(cache_key)
          @cached_token && @cached_token[:key] == cache_key && Time.now.to_f < @cached_token[:expires_at] - 60
        end

        def fetch_oauth_token(client_id, secret, cache_key)
          headers = { 'Authorization' => "Basic #{Base64.strict_encode64("#{client_id}:#{secret}")}",
                      'Content-Type' => 'application/x-www-form-urlencoded' }
          response = Molecule::HTTP.post("#{base_url}/v1/oauth2/token", 'grant_type=client_credentials',
                                         headers:, responseType: 'text')
          store_token(response, cache_key)
        rescue Molecule::HTTP::Error => e
          raise oauth_error(e)
        end

        def store_token(response, cache_key)
          body = safe_json(response[:data]) || {}
          token = body[:access_token]
          raise PayPalApiError.new(response[:status], 'PayPal OAuth token response missing access_token') unless token

          @cached_token = { key: cache_key, token:, expires_at: Time.now.to_f + (body[:expires_in] || 300) }
          token
        end

        def oauth_error(error)
          res = error.response || {}
          body = safe_json(res[:data]) || {}
          reason = body[:error_description] || body[:error] || res[:statusText]
          PayPalApiError.new(res[:status].to_i, "PayPal OAuth token request failed (#{res[:status]}): #{reason}",
                             name: body[:error])
        end

        def api_request(path, method: 'GET', body: nil, headers: {})
          req_headers = { 'Authorization' => "Bearer #{access_token}" }.merge(headers)
          req_headers['Content-Type'] = 'application/json' unless body.nil?
          res = Molecule::HTTP.request("#{base_url}#{path}", method:, headers: req_headers,
                                                             body: body.nil? ? nil : JSON.generate(body),
                                                             responseType: 'text')
          res[:status] == 204 ? nil : safe_json(res[:data])
        rescue Molecule::HTTP::Error => e
          raise paypal_api_error(method, path, e)
        end

        def paypal_api_error(method, path, error)
          res = error.response || {}
          body = safe_json(res[:data]) || {}
          reason = body[:message] || body[:error_description] || res[:statusText]
          PayPalApiError.new(res[:status].to_i, "PayPal #{method} #{path} failed (#{res[:status]}): #{reason}",
                             name: body[:name] || body[:error], debug_id: body[:debug_id])
        end

        def safe_json(raw)
          return raw if raw.is_a?(Hash)
          return nil if raw.to_s.empty?

          JSON.parse(raw, symbolize_names: true)
        rescue JSON::ParserError
          nil
        end

        def parse_ms(value)
          return nil if value.to_s.empty?

          (Time.parse(value).to_r * 1000).round
        rescue ArgumentError
          nil
        end
      end

      # PayPal REST endpoints for products, billing plans, subscriptions, orders and webhooks.
      module PayPalClient
        include PayPalTransport

        def create_product(**options)
          body = { name: options.fetch(:name), description: options[:description],
                   type: options.fetch(:type, 'SERVICE'), category: 'SOFTWARE' }.compact
          { id: api_request('/v1/catalogs/products', method: 'POST', body:).fetch(:id) }
        end

        def create_plan(**options)
          cycle = plan_cycle(options)
          body = { product_id: options.fetch(:productId), name: options.fetch(:name), billing_cycles: [cycle],
                   payment_preferences: { auto_bill_outstanding: true, payment_failure_threshold: 3 } }
          { id: api_request('/v1/billing/plans', method: 'POST', body:).fetch(:id) }
        end

        def get_plan(plan_id)
          api_request("/v1/billing/plans/#{URI.encode_uri_component(plan_id)}")
        end

        def create_subscription(**options)
          body = subscription_create_body(options)
          headers = options[:idempotencyKey] ? { 'PayPal-Request-Id' => options[:idempotencyKey] } : {}
          sub = api_request('/v1/billing/subscriptions', method: 'POST', body:, headers:)
          { id: sub[:id], url: approve_url(sub[:links]) }
        end

        def get_subscription(subscription_id)
          api_request("/v1/billing/subscriptions/#{URI.encode_uri_component(subscription_id)}")
        end

        def cancel_billing_subscription?(subscription_id, reason = nil)
          path = "/v1/billing/subscriptions/#{URI.encode_uri_component(subscription_id)}/cancel"
          api_request(path, method: 'POST', body: { reason: reason || 'Canceled by the subscriber' })
          true
        end
        alias cancel_billing_subscription cancel_billing_subscription?

        def revise_subscription(subscription_id, plan_id)
          path = "/v1/billing/subscriptions/#{URI.encode_uri_component(subscription_id)}/revise"
          sub = api_request(path, method: 'POST', body: { plan_id: })
          { subscription: sub, approveUrl: approve_url(sub[:links]) }
        end

        def create_order(**options)
          body = order_create_body(options)
          headers = options[:idempotencyKey] ? { 'PayPal-Request-Id' => options[:idempotencyKey] } : {}
          order = api_request('/v2/checkout/orders', method: 'POST', body:, headers:)
          { id: order[:id], url: approve_url(order[:links]) }
        end

        def get_order(order_id)
          api_request("/v2/checkout/orders/#{URI.encode_uri_component(order_id)}")
        end

        def capture_order(order_id)
          api_request("/v2/checkout/orders/#{URI.encode_uri_component(order_id)}/capture", method: 'POST')
        end

        def verify_webhook_signature(**params)
          webhook_id = require_paypal_secret('PAYPAL_WEBHOOK_ID', 'payment webhook verification')
          res = api_request('/v1/notifications/verify-webhook-signature',
                            method: 'POST', body: webhook_verify_body(params, webhook_id))
          return nil unless res && res[:verification_status] == 'SUCCESS'

          event = params.fetch(:webhookEvent)
          { id: event[:id].is_a?(String) ? event[:id] : nil,
            type: event[:event_type].is_a?(String) ? event[:event_type] : '',
            resource: event[:resource] || {} }.compact
        end

        private

        def approve_url(links)
          links&.find { |link| link[:rel] == 'approve' }&.dig(:href)
        end

        def plan_cycle(options)
          { frequency: { interval_unit: options.fetch(:interval), interval_count: options.fetch(:intervalCount, 1) },
            tenure_type: 'REGULAR', sequence: 1, total_cycles: 0,
            pricing_scheme: { fixed_price: { value: options.fetch(:price),
                                             currency_code: options.fetch(:currency, 'USD') } } }
        end

        def subscription_create_body(options)
          qty = options[:quantity]
          ctx = { return_url: options.fetch(:returnUrl), cancel_url: options.fetch(:cancelUrl),
                  user_action: 'SUBSCRIBE_NOW' }
          body = { plan_id: options.fetch(:planId), application_context: ctx }
          body[:custom_id] = options[:customId] unless options[:customId].to_s.empty?
          body[:quantity] = qty.to_s if qty && qty > 1
          body
        end

        def order_create_body(options)
          unit = { amount: { currency_code: options.fetch(:currency, 'USD'), value: options.fetch(:amount) } }
          unit[:reference_id] = options[:referenceId] unless options[:referenceId].to_s.empty?
          unit[:custom_id] = options[:customId] unless options[:customId].to_s.empty?
          ctx = { return_url: options.fetch(:returnUrl), cancel_url: options.fetch(:cancelUrl),
                  user_action: 'PAY_NOW' }
          { intent: 'CAPTURE', purchase_units: [unit], application_context: ctx }
        end

        def webhook_verify_body(params, webhook_id)
          { auth_algo: params.fetch(:authAlgo), cert_url: params.fetch(:certUrl),
            transmission_id: params.fetch(:transmissionId), transmission_sig: params.fetch(:transmissionSig),
            transmission_time: params.fetch(:transmissionTime), webhook_id:,
            webhook_event: params.fetch(:webhookEvent) }
        end
      end
    end
  end
end
