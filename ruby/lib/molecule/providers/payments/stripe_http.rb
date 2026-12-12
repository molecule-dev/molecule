# frozen_string_literal: true

require 'json'
require 'openssl'
require 'uri'
require_relative '../../http'
require_relative '../../secrets'

module Molecule
  module Providers
    module Payments
      # Error returned by the Stripe REST API.
      class StripeApiError < StandardError
        attr_reader :status, :code, :type

        def initialize(message, status: nil, code: nil, type: nil)
          @status = status
          @code = code
          @type = type
          super(message)
        end
      end

      # Card decline error carrying Stripe's decline code and PaymentIntent.
      class StripeCardError < StripeApiError
        attr_reader :decline_code, :payment_intent

        def initialize(message, decline_code: nil, payment_intent: nil, **rest)
          @decline_code = decline_code
          @payment_intent = payment_intent
          super(message, **rest)
        end
      end

      # Raised when a Stripe webhook signature fails verification.
      class StripeSignatureError < StandardError; end

      # Stripe REST form encoding, HTTP transport, and HMAC-SHA256 webhook verification.
      module StripeHttp
        API_BASE = 'https://api.stripe.com'
        DEFAULT_TIMEOUT_MS = 15_000
        DEFAULT_TOLERANCE_SECONDS = 300

        module_function

        def require_secret(key, capability)
          value = ENV.fetch(key, nil)
          return value unless value.to_s.empty?

          Secrets.register_package('@molecule/api-payments-stripe')
          raise Secrets.config_not_configured_error(key, capability)
        end

        def request(method, path, params: nil, idempotency_key: nil, stripe_account: nil)
          key = require_secret('STRIPE_SECRET_KEY', 'payments')
          url, body = build_url_and_body(method, path, params)
          headers = build_headers(key, body, idempotency_key, stripe_account)
          res = Molecule::HTTP.request(url, method:, headers:, body:, timeout: DEFAULT_TIMEOUT_MS, responseType: 'text')
          parse_json(res[:data])
        rescue Molecule::HTTP::Error => e
          raise stripe_error(e)
        end

        def build_url_and_body(method, path, params)
          encoded = params ? encode_form(params) : ''
          return ["#{API_BASE}#{path}", encoded.empty? ? nil : encoded] if method == 'POST'

          query = encoded.empty? ? '' : "?#{encoded}"
          ["#{API_BASE}#{path}#{query}", nil]
        end

        def build_headers(key, body, idempotency_key, stripe_account)
          headers = { 'Authorization' => "Bearer #{key}", 'Accept' => 'application/json' }
          headers['Content-Type'] = 'application/x-www-form-urlencoded' if body
          headers['Idempotency-Key'] = idempotency_key unless idempotency_key.to_s.empty?
          headers['Stripe-Account'] = stripe_account unless stripe_account.to_s.empty?
          headers
        end

        def encode_form(params)
          flatten_params(params).map do |key, val|
            "#{URI.encode_www_form_component(key)}=#{URI.encode_www_form_component(val)}"
          end.join('&')
        end

        def flatten_params(obj, prefix = nil, pairs = [])
          return flatten_hash(obj, prefix, pairs) if obj.is_a?(Hash)
          return flatten_array(obj, prefix, pairs) if obj.is_a?(Array)

          pairs << [prefix, obj.to_s]
        end

        def flatten_hash(obj, prefix, pairs)
          obj.each { |k, v| flatten_params(v, prefix ? "#{prefix}[#{k}]" : k.to_s, pairs) unless v.nil? }
          pairs
        end

        def flatten_array(obj, prefix, pairs)
          obj.each_with_index { |v, i| flatten_params(v, "#{prefix}[#{i}]", pairs) unless v.nil? }
          pairs
        end

        def stripe_error(error)
          res = error.response || {}
          parsed = parse_json(res[:data]) || {}
          err = parsed[:error].is_a?(Hash) ? parsed[:error] : {}
          msg = err[:message] || error.message
          return card_error(msg, res[:status], err) if err[:type] == 'card_error'

          StripeApiError.new(msg, status: res[:status], code: err[:code], type: err[:type])
        end

        def card_error(msg, status, err)
          StripeCardError.new(msg, status:, code: err[:code], type: err[:type],
                                   decline_code: err[:decline_code], payment_intent: err[:payment_intent])
        end

        def parse_json(raw)
          return raw if raw.is_a?(Hash)
          return nil if raw.to_s.empty?

          JSON.parse(raw, symbolize_names: true)
        rescue JSON::ParserError
          nil
        end

        def verify_webhook_signature(payload, signature, secret_override = nil, now: Time.now.to_i,
                                     tolerance: DEFAULT_TOLERANCE_SECONDS)
          secret = secret_override
          secret = require_secret('STRIPE_WEBHOOK_SECRET', 'payment webhook verification') if secret.to_s.empty?
          StripeWebhook.verify(payload, signature, secret, now:, tolerance:)
        end
      end

      # Stripe webhook header parsing and HMAC-SHA256 verification.
      module StripeWebhook
        module_function

        def verify(payload, signature, secret, now:, tolerance:)
          timestamp, sigs = parse_signature_header(signature)
          check_signature_match(payload, timestamp, sigs, secret)
          check_tolerance(timestamp, now, tolerance)
          event = JSON.parse(payload.to_s, symbolize_names: true)
          obj = event.dig(:data, :object)
          { type: event[:type], data: { object: obj.is_a?(Hash) ? obj : {} } }
        end

        def parse_signature_header(signature)
          pairs = signature_pairs(signature)
          stamp = extract_timestamp(pairs)
          sigs = extract_v1_signatures(pairs)
          return [stamp, sigs] if stamp && !sigs.empty?

          raise StripeSignatureError, 'Unable to extract timestamp and signatures from header'
        end

        def signature_pairs(signature)
          signature.to_s.split(',').map { |part| part.split('=', 2).map(&:strip) }
        end

        def extract_timestamp(pairs)
          raw = pairs.reverse.assoc('t')&.last
          Integer(raw, 10, exception: false)
        end

        def extract_v1_signatures(pairs)
          pairs.filter_map { |key, val| val if key == 'v1' && !val.to_s.empty? }
        end

        def check_signature_match(payload, timestamp, sigs, secret)
          expected = OpenSSL::HMAC.hexdigest('SHA256', secret, "#{timestamp}.#{payload}")
          return if sigs.any? { |sig| sig.bytesize == expected.bytesize && OpenSSL.secure_compare(expected, sig) }

          raise StripeSignatureError, 'No signatures found matching the expected signature for payload'
        end

        def check_tolerance(timestamp, now, tolerance)
          return unless tolerance.positive? && (now - timestamp).abs > tolerance

          raise StripeSignatureError, 'Timestamp outside the tolerance zone'
        end
      end
    end
  end
end
