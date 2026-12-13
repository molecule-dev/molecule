# frozen_string_literal: true

require 'json'
require 'uri'
require_relative '../../http'
require_relative '../../secrets'
require_relative 'stripe_identity_webhook'

module Molecule
  module Providers
    module Kyc
      # Stripe Identity KYC provider implementing KycProvider over Molecule::HTTP.
      class StripeIdentity
        DEFAULT_API_BASE_URL = 'https://api.stripe.com'
        DEFAULT_API_VERSION = '2024-06-20'
        DEFAULT_TIMEOUT_MS = 15_000
        DEFAULT_TOLERANCE_SECONDS = 300

        def initialize(**options)
          @secret_key = options[:secretKey]
          @webhook_secret = options[:webhookSecret]
          @api_base_url = options.fetch(:apiBaseUrl, DEFAULT_API_BASE_URL)
          @api_version = options.fetch(:apiVersion, DEFAULT_API_VERSION)
          @timeout_ms = options.fetch(:timeoutMs, DEFAULT_TIMEOUT_MS)
          @tolerance = options.fetch(:webhookToleranceSeconds, DEFAULT_TOLERANCE_SECONDS)
        end

        def create_verification_session(options)
          raw = stripe_fetch('POST', '/v1/identity/verification_sessions', 'createSession',
                             body: build_create_body(options))
          StripeIdentityFormat.to_session(raw)
        end

        def get_verification_status(session_id)
          path = "/v1/identity/verification_sessions/#{URI.encode_uri_component(session_id)}"
          StripeIdentityFormat.to_status(stripe_fetch('GET', path, 'getStatus'))
        end

        def cancel_verification_session(session_id)
          path = "/v1/identity/verification_sessions/#{URI.encode_uri_component(session_id)}/cancel"
          StripeIdentityFormat.to_status(stripe_fetch('POST', path, 'cancelSession'))
        end

        def process_webhook(headers, raw_body, now: (Time.now.to_f * 1000).floor)
          sig = StripeIdentityWebhook.header_value(headers, 'stripe-signature')
          StripeIdentityWebhook.verify_stripe_signature(raw_body, sig, webhook_secret, @tolerance, now:)
          StripeIdentityWebhook.parse_webhook_event(raw_body)
        end

        private

        def secret_key
          key = @secret_key || ENV.fetch('STRIPE_SECRET_KEY', nil)
          return key unless key.to_s.empty?

          Secrets.register_package('@molecule/api-kyc-stripe-identity')
          raise Secrets.config_not_configured_error('STRIPE_SECRET_KEY', 'identity verification')
        end

        def webhook_secret
          secret = @webhook_secret || ENV.fetch('STRIPE_IDENTITY_WEBHOOK_SECRET', nil)
          return secret unless secret.to_s.empty?

          Secrets.register_package('@molecule/api-kyc-stripe-identity')
          raise Secrets.config_not_configured_error('STRIPE_IDENTITY_WEBHOOK_SECRET', 'identity verification webhooks')
        end

        def build_create_body(options)
          fields = { 'type' => options.fetch(:type), 'metadata[molecule_user_id]' => options.fetch(:userId),
                     'metadata[molecule_verification_type]' => options.fetch(:type) }
          fields['return_url'] = options[:returnUrl] unless options[:returnUrl].to_s.empty?
          (options[:metadata] || {}).each { |key, val| fields["metadata[#{key}]"] = val.to_s }
          URI.encode_www_form(fields)
        end

        def stripe_fetch(method, path, scope, body: nil)
          res = Molecule::HTTP.request("#{@api_base_url}#{path}",
                                       method:, headers: stripe_headers(method), body:,
                                       timeout: @timeout_ms, responseType: 'text')
          JSON.parse(res.fetch(:data), symbolize_names: true)
        rescue Molecule::Secrets::NotConfigured
          raise
        rescue Molecule::HTTP::Error => e
          raise handle_http_error(scope, e)
        rescue StandardError
          raise StripeIdentityFormat.sanitize_error(scope)
        end

        def stripe_headers(method)
          headers = { 'authorization' => "Bearer #{secret_key}", 'accept' => 'application/json',
                      'stripe-version' => @api_version }
          headers['content-type'] = 'application/x-www-form-urlencoded' if method == 'POST'
          headers
        end

        def handle_http_error(scope, error)
          return StripeIdentityFormat.sanitize_error(scope, code: 'timeout') if error.timeout?

          code = extract_error_code(error.response[:data])
          StripeIdentityFormat.sanitize_error(scope, status: error.response[:status], code:)
        end

        def extract_error_code(raw)
          parsed = raw.is_a?(Hash) ? raw : JSON.parse(raw.to_s, symbolize_names: true)
          parsed.dig(:error, :code)
        rescue JSON::ParserError
          nil
        end
      end
    end
  end
end
