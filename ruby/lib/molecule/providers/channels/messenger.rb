# frozen_string_literal: true

require_relative 'support'
require_relative 'messenger_payloads'

module Molecule
  module Providers
    module Channels
      # Facebook Messenger Send API delivery and X-Hub-Signature-256 webhook verification.
      class Messenger
        include Support
        include MessengerPayloads

        LABEL = 'Messenger'
        DEFAULT_API_BASE_URL = 'https://graph.facebook.com'
        DEFAULT_API_VERSION = 'v22.0'
        DEFAULT_TIMEOUT_MS = 10_000
        SIGNATURE_HEADER = 'x-hub-signature-256'
        FEATURES = { text: true, buttons: true, attachments: true, threads: false, signedWebhooks: true }.freeze

        def initialize(**config)
          @page_access_token = config_value(config, %i[pageAccessToken page_access_token],
                                            env_key: 'CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN')
          @app_secret = config_value(config, %i[appSecret app_secret], env_key: 'CHANNEL_MESSENGER_APP_SECRET')
          @api_base_url = config_value(config, %i[apiBaseUrl api_base_url],
                                       default: DEFAULT_API_BASE_URL).sub(%r{/+\z}, '')
          @api_version = config_value(config, %i[apiVersion api_version], default: DEFAULT_API_VERSION)
          @timeout_ms = config_value(config, %i[timeoutMs timeout_ms], default: DEFAULT_TIMEOUT_MS)
          @default_messaging_type = config_value(config, %i[defaultMessagingType default_messaging_type],
                                                 default: 'RESPONSE')
        end

        def name = 'messenger'
        def list_supported_features = FEATURES

        def send_message(to, message)
          raise 'Messenger recipient (PSID) is required.' unless present?(to)
          raise 'Messenger page access token is not configured.' unless present?(@page_access_token)

          body = send_request_body(to, message)
          parsed = post_json(send_url, body, headers: { 'Content-Type' => 'application/json' })
          raise 'Messenger rejected the message.' if field(parsed, :error)

          { messageId: field(parsed, :message_id) || '', deliveredAt: Time.now.utc }
        end

        def verify_webhook_signature?(headers, body)
          return false unless present?(@app_secret)

          provided = lookup_header(headers, SIGNATURE_HEADER)
          match = present?(provided) ? /\Asha256=([0-9a-fA-F]+)\z/.match(provided.strip) : nil
          return false unless match

          computed = OpenSSL::HMAC.hexdigest('SHA256', @app_secret, body.to_s.b)
          secure_equal?(computed, match[1].downcase)
        end
        alias verify_webhook_signature verify_webhook_signature?

        def parse_inbound(payload)
          raise 'Messenger inbound payload is not an object.' unless payload.is_a?(Hash)

          messaging = first_messaging_entry(payload)
          raise 'Messenger inbound payload has no messaging entries.' unless messaging.is_a?(Hash)

          inbound_from_messaging(messaging, payload)
        end

        private

        def send_url
          token = Molecule::HTTP.encode(@page_access_token)
          "#{@api_base_url}/#{@api_version}/me/messages?access_token=#{token}"
        end

        def send_request_body(to, message)
          { recipient: { id: to }, messaging_type: @default_messaging_type, message: build_message_part(message) }
        end

        def first_messaging_entry(payload)
          entries = field(payload, :entry)
          entry = entries.is_a?(Array) ? entries.first : nil
          messaging_list = entry.is_a?(Hash) ? field(entry, :messaging) : nil
          messaging_list.is_a?(Array) ? messaging_list.first : nil
        end
      end
    end
  end
end
