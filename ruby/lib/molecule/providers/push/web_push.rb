# frozen_string_literal: true

require 'json'
require_relative '../../bond'
require_relative '../../http'
require_relative 'web_push_crypto'

module Molecule
  module Providers
    module Push
      # Error raised when a Web Push service responds with a non-2xx status.
      class WebPushError < StandardError
        attr_reader :status_code, :headers, :body, :endpoint

        def initialize(message, status_code:, headers:, body:, endpoint:)
          @status_code = status_code
          @headers = headers
          @body = body
          @endpoint = endpoint
          super(message)
        end
      end

      # Validation and RFC 8291/8292 request assembly for Web Push.
      module WebPushRequest
        DEFAULT_TTL = 2_419_200
        SUPPORTED_URGENCY = %w[very-low low normal high].freeze
        TOPIC_RE = /\A[A-Za-z0-9_-]+\z/

        module_function

        def validate_subscription(subscription)
          endpoint = subscription.is_a?(Hash) ? subscription[:endpoint] : nil
          raise ArgumentError, 'You must pass in a subscription with at least an endpoint.' if endpoint.to_s.empty?

          keys = subscription[:keys]
          return if keys.is_a?(Hash) && !keys[:p256dh].to_s.empty? && !keys[:auth].to_s.empty?

          raise ArgumentError, "To send a message with a payload, the subscription must have 'auth' and 'p256dh' keys."
        end

        def validate_options(options)
          return { ttl: DEFAULT_TTL, urgency: 'normal', topic: nil } unless options.is_a?(Hash)

          { ttl: validate_ttl(options[:ttl]), urgency: validate_urgency(options[:urgency]),
            topic: validate_topic(options[:topic]) }
        end

        def validate_ttl(ttl)
          return DEFAULT_TTL if ttl.nil?

          num = Float(ttl, exception: false)
          raise ArgumentError, 'TTL should be a number and should be at least 0' if num.nil? || num.negative?

          num == num.to_i ? num.to_i : num
        end

        def validate_urgency(urgency)
          return 'normal' if urgency.nil?
          return urgency if SUPPORTED_URGENCY.include?(urgency)

          raise ArgumentError, 'Unsupported urgency specified.'
        end

        def validate_topic(topic)
          return nil if topic.nil? || topic == ''

          unless TOPIC_RE.match?(topic)
            raise ArgumentError, 'Unsupported characters set use the URL or filename-safe Base64 characters set'
          end

          if topic.length > 32
            raise ArgumentError, 'use maximum of 32 characters from the URL or filename-safe Base64 characters set'
          end

          topic
        end

        def build(subscription, payload_json, options, vapid)
          validate_subscription(subscription)
          settings = validate_options(options)
          keys = subscription.fetch(:keys)
          body = WebPushCrypto.encrypt_aes128gcm(keys.fetch(:p256dh), keys.fetch(:auth), payload_json)
          headers = request_headers(subscription[:endpoint], body.bytesize, settings, vapid)
          { endpoint: subscription[:endpoint], headers:, body: }
        end

        def request_headers(endpoint, length, settings, vapid)
          headers = { 'TTL' => settings[:ttl].to_s, 'Content-Length' => length.to_s,
                      'Content-Type' => 'application/octet-stream', 'Content-Encoding' => 'aes128gcm',
                      'Authorization' => WebPushCrypto.vapid_authorization(endpoint, vapid),
                      'Urgency' => settings[:urgency] }
          headers['Topic'] = settings[:topic] if settings[:topic]
          headers
        end
      end

      # Web Push provider implementing VAPID ES256 and RFC 8291 aes128gcm over Molecule::HTTP.
      class WebPush
        NOT_CONFIGURED = 'Push notifications not configured. Set VAPID_EMAIL, VAPID_PUBLIC_KEY, and VAPID_PRIVATE_KEY.'

        def initialize
          @configured = false
          @public_key = nil
          @vapid = nil
        end

        def configure(config = nil)
          cfg = config || {}
          email, pub, priv = resolve_vapid_fields(cfg)
          return warn_missing(email, pub, priv) if [email, pub, priv].any? { |val| val.to_s.empty? }

          apply_vapid(email, pub, priv)
        end

        def resolve_vapid_fields(cfg)
          [cfg[:email] || ENV.fetch('VAPID_EMAIL', nil),
           cfg[:publicKey] || ENV.fetch('VAPID_PUBLIC_KEY', nil),
           cfg[:privateKey] || ENV.fetch('VAPID_PRIVATE_KEY', nil)]
        end

        def send(subscription, payload, options = nil)
          configure unless @configured
          raise NOT_CONFIGURED unless @configured

          req = WebPushRequest.build(subscription, JSON.generate(payload), options, @vapid)
          deliver(req)
        rescue StandardError
          Bond.logger.error('WebPush send error')
          raise
        end

        def send_many(subscriptions, payload, options = nil)
          subscriptions.map do |subscription|
            { subscription:, result: send(subscription, payload, options) }
          rescue StandardError => e
            { subscription:, error: e }
          end
        end

        def generate_vapid_keys = WebPushCrypto.generate_vapid_keys
        def public_key = @public_key || ENV.fetch('VAPID_PUBLIC_KEY', nil)
        alias get_public_key public_key

        private

        def apply_vapid(email, pub, priv)
          subject = email.start_with?('mailto:', 'https:') ? email : "mailto:#{email}"
          @vapid = { subject:, publicKey: pub, privateKey: priv }
          @public_key = pub
          @configured = true
        end

        def warn_missing(email, pub, priv)
          missing = []
          missing << 'VAPID_EMAIL' if email.to_s.empty?
          missing << 'VAPID_PUBLIC_KEY' if pub.to_s.empty?
          missing << 'VAPID_PRIVATE_KEY' if priv.to_s.empty?
          Bond.logger.warn("Push notifications disabled: missing #{missing.join(', ')}")
        end

        def deliver(req)
          res = Molecule::HTTP.post(req[:endpoint], req[:body], headers: req[:headers], responseType: 'text')
          { statusCode: res[:status], headers: res[:headers] || {}, body: res[:data].to_s }
        rescue Molecule::HTTP::Error => e
          raise build_push_error(e.response || {}, req[:endpoint])
        end

        def build_push_error(res, endpoint)
          WebPushError.new('Received unexpected response code', status_code: res[:status].to_i,
                                                                headers: res[:headers] || {},
                                                                body: res[:data].to_s, endpoint:)
        end
      end
    end
  end
end
