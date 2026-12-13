# frozen_string_literal: true

require_relative 'support'
require_relative 'whatsapp_payloads'
require_relative 'whatsapp_inbound'

module Molecule
  module Providers
    module Channels
      # WhatsApp Cloud API delivery and X-Hub-Signature-256 webhook verification.
      class WhatsApp
        include Support
        include WhatsAppPayloads
        include WhatsAppInbound

        LABEL = 'WhatsApp'
        DEFAULT_API_BASE_URL = 'https://graph.facebook.com'
        DEFAULT_API_VERSION = 'v22.0'
        DEFAULT_TIMEOUT_MS = 10_000
        SIGNATURE_HEADER = 'x-hub-signature-256'
        SIGNATURE_PREFIX = 'sha256='
        FEATURES = { text: true, buttons: true, attachments: true, threads: false, signedWebhooks: true }.freeze

        def initialize(**config)
          @access_token = config_value(config, %i[accessToken access_token], env_key: 'CHANNEL_WHATSAPP_ACCESS_TOKEN')
          @phone_number_id = config_value(config, %i[phoneNumberId phone_number_id],
                                          env_key: 'CHANNEL_WHATSAPP_PHONE_NUMBER_ID')
          @app_secret = config_value(config, %i[appSecret app_secret], env_key: 'CHANNEL_WHATSAPP_APP_SECRET')
          @api_base_url = config_value(config, %i[apiBaseUrl api_base_url],
                                       default: DEFAULT_API_BASE_URL).sub(%r{/+\z}, '')
          @api_version = config_value(config, %i[apiVersion api_version], default: DEFAULT_API_VERSION)
          @timeout_ms = config_value(config, %i[timeoutMs timeout_ms], default: DEFAULT_TIMEOUT_MS)
        end

        def name = 'whatsapp'
        def list_supported_features = FEATURES.dup

        def send_message(to, message)
          raise 'WhatsApp access token is not configured.' unless present?(@access_token)
          raise 'WhatsApp phone-number id is not configured.' unless present?(@phone_number_id)

          result = post_json(messages_url, pick_request_body(to, message), headers: auth_headers)
          id = extract_message_id(result)
          raise 'WhatsApp Cloud API response did not include a message id.' unless present?(id)

          { messageId: id, deliveredAt: Time.now.utc }
        end

        def verify_webhook_signature?(headers, body)
          return false unless present?(@app_secret)

          provided = lookup_header(headers, SIGNATURE_HEADER)&.strip
          return false unless provided&.start_with?(SIGNATURE_PREFIX)

          given = provided.delete_prefix(SIGNATURE_PREFIX).strip.downcase
          expected = OpenSSL::HMAC.hexdigest('SHA256', @app_secret, body.to_s.b)
          secure_equal?(given, expected)
        end
        alias verify_webhook_signature verify_webhook_signature?

        def parse_inbound(payload)
          raise 'WhatsApp inbound payload is not an object.' unless payload.is_a?(Hash)

          value = extract_change_value(payload)
          raise 'WhatsApp inbound payload did not match a supported webhook variant.' unless value.is_a?(Hash)

          messages = field(value, :messages)
          return inbound_from_message(messages.first, payload) if messages.is_a?(Array) && messages.first.is_a?(Hash)

          { from: dig_field(value, :metadata, :display_phone_number) || '', channel: 'whatsapp',
            payload:, receivedAt: Time.now.utc }
        end

        private

        def messages_url = "#{@api_base_url}/#{@api_version}/#{@phone_number_id}/messages"
        def auth_headers = { 'Content-Type' => 'application/json', 'Authorization' => "Bearer #{@access_token}" }

        def extract_message_id(result)
          messages = field(result, :messages)
          field(messages.first, :id) if messages.is_a?(Array)
        end
      end
    end
  end
end
