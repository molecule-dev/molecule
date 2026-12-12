# frozen_string_literal: true

require 'uri'
require_relative '../../http'
require_relative 'support'
require_relative 'reply_bridge'
require_relative 'ses_mime'
require_relative 'ses_notification'

module Molecule
  module Providers
    module EmailsInbound
      # AWS SES inbound-email provider over Amazon SNS with fail-closed origin pinning.
      class Ses
        include Support
        include ReplyBridge
        include SesMime
        include SesNotification

        CERT_FETCH_TIMEOUT_MS = 5000
        SNS_SIGNING_CERT_HOST = /\Asns\.[a-z]{2}(?:-gov)?-[a-z]+-\d\.amazonaws\.com(?:\.cn)?\z/
        SUBSCRIPTION_KEYS = %w[Message MessageId SubscribeURL Timestamp Token TopicArn Type].freeze
        NOTIFICATION_KEYS = %w[Message MessageId Subject Timestamp TopicArn Type].freeze
        FAIL_CLOSED_MESSAGE = 'Neither AWS_SES_INBOUND_TOPIC_ARN nor AWS_SES_INBOUND_ACCOUNT_ID is set — ' \
                              'SES inbound webhook verification is fail-closed without an origin pin. ' \
                              'Set AWS_SES_INBOUND_TOPIC_ARN to the exact topic ARN your SES receipt rule ' \
                              'publishes to, or AWS_SES_INBOUND_ACCOUNT_ID to your 12-digit AWS account id, ' \
                              'in api/.env.'

        def self.allowed_signing_cert_url?(url)
          uri = URI.parse(url.to_s)
          uri.is_a?(URI::HTTPS) && uri.userinfo.nil? &&
            SNS_SIGNING_CERT_HOST.match?(uri.host.to_s) && uri.path.to_s.downcase.end_with?('.pem')
        rescue URI::InvalidURIError, ArgumentError
          false
        end

        def self.build_sns_canonical_string(payload)
          type = payload.key?(:Type) ? payload[:Type] : payload['Type']
          keys = CONFIRMATION_TYPES.include?(type) ? SUBSCRIPTION_KEYS : NOTIFICATION_KEYS
          parts = keys.each_with_object([]) do |key, out|
            val = payload.key?(key.to_sym) ? payload[key.to_sym] : payload[key]
            out.push(key, val) unless val.nil?
          end
          "#{parts.join("\n")}\n"
        end

        def initialize
          @cert_cache = {}
        end

        def supports_reply? = true
        alias supports_reply supports_reply?
        def reset_signing_cert_cache = @cert_cache.clear
        def allowed_signing_cert_url?(url) = self.class.allowed_signing_cert_url?(url)
        def build_sns_canonical_string(payload) = self.class.build_sns_canonical_string(payload)

        def verify_signature(_headers, body)
          parsed = safe_parse_sns(body)
          return false unless parsed && verify_origin_pin!(parsed)

          pem = fetch_signing_cert(field(parsed, :SigningCertURL))
          verify_sns_crypto(parsed, pem)
        end

        def parse_webhook_payload(_headers, body)
          parsed = parse_sns_payload!(body)
          type = field(parsed, :Type)
          return synthetic_confirmation(parsed, type) if CONFIRMATION_TYPES.include?(type)

          parse_ses_notification(parsed)
        end

        def reply_to(email, reply) = reply_via_emails_bond(email, reply)

        private

        def safe_parse_sns(body)
          parsed = parse_json_body(body)
          parsed if sns_payload?(parsed)
        rescue JSON::ParserError
          nil
        end

        def verify_origin_pin!(parsed)
          topic = trimmed_env('AWS_SES_INBOUND_TOPIC_ARN')
          account = trimmed_env('AWS_SES_INBOUND_ACCOUNT_ID')
          raise_missing_pin! if topic.nil? && account.nil?

          topic_arn = field(parsed, :TopicArn)
          (topic && topic_arn == topic) || (account && topic_arn_account_id(topic_arn) == account)
        end

        def trimmed_env(key)
          val = ENV.fetch(key, nil)&.strip
          val if present?(val)
        end

        def raise_missing_pin!
          Molecule::Secrets.register_package('@molecule/api-emails-inbound-ses')
          raise Molecule::Secrets::NotConfigured, FAIL_CLOSED_MESSAGE
        end

        def topic_arn_account_id(arn)
          return unless arn.is_a?(String) && !arn.empty?

          parts = arn.split(':')
          account = parts.length >= 6 ? parts[4] : nil
          account if account && /\A\d{12}\z/.match?(account)
        end

        def fetch_signing_cert(url)
          return unless allowed_signing_cert_url?(url)
          return @cert_cache[url] if @cert_cache.key?(url)

          pem = Molecule::HTTP.get(url, timeout: CERT_FETCH_TIMEOUT_MS, responseType: 'text')[:data].to_s
          @cert_cache[url] = pem if pem.include?('BEGIN CERTIFICATE')
        rescue StandardError
          nil
        end

        def verify_sns_crypto(parsed, pem)
          digest = { '2' => 'SHA256', '1' => 'SHA1' }[field(parsed, :SignatureVersion)]
          return false unless pem && digest

          sig_bytes = Base64.decode64(field(parsed, :Signature))
          return false if sig_bytes.empty?

          OpenSSL::X509::Certificate.new(pem).public_key.verify(digest, sig_bytes, build_sns_canonical_string(parsed))
        rescue StandardError
          false
        end
      end
    end
  end
end
