# frozen_string_literal: true

require_relative 'support'
require_relative 'telegram_payloads'

module Molecule
  module Providers
    module Channels
      # Telegram Bot API delivery and X-Telegram-Bot-Api-Secret-Token webhook verification.
      class Telegram
        include Support
        include TelegramPayloads

        LABEL = 'Telegram'
        DEFAULT_API_BASE_URL = 'https://api.telegram.org'
        DEFAULT_TIMEOUT_MS = 10_000
        SECRET_TOKEN_HEADER = 'x-telegram-bot-api-secret-token'
        FEATURES = { text: true, buttons: true, attachments: true, threads: true, signedWebhooks: false }.freeze

        def initialize(**config)
          @bot_token = config_value(config, %i[botToken bot_token], env_key: 'CHANNEL_TELEGRAM_BOT_TOKEN')
          @webhook_secret = config_value(config, %i[webhookSecret webhook_secret],
                                         env_key: 'CHANNEL_TELEGRAM_WEBHOOK_SECRET')
          @default_parse_mode = config_value(config, %i[defaultParseMode default_parse_mode], default: 'HTML')
          @api_base_url = config_value(config, %i[apiBaseUrl api_base_url],
                                       default: DEFAULT_API_BASE_URL).sub(%r{/+\z}, '')
          @timeout_ms = config_value(config, %i[timeoutMs timeout_ms], default: DEFAULT_TIMEOUT_MS)
        end

        def name = 'telegram'
        def list_supported_features = FEATURES

        def send_message(to, message)
          raise 'Telegram bot token is not configured.' unless present?(@bot_token)

          bot_method = pick_bot_method(message)
          body = build_request_body(to, message, bot_method)
          result = call_bot_api(bot_method, body)
          date = field(result, :date)
          delivered = date.is_a?(Numeric) && !date.zero? ? Time.at(date).utc : Time.now.utc
          { messageId: field(result, :message_id).to_s, deliveredAt: delivered }
        end

        def verify_webhook_signature?(headers, _body)
          return false unless present?(@webhook_secret)

          provided = lookup_header(headers, SECRET_TOKEN_HEADER)
          present?(provided) && secure_equal?(provided, @webhook_secret)
        end
        alias verify_webhook_signature verify_webhook_signature?

        def parse_inbound(payload)
          raise 'Telegram inbound payload is not an object.' unless payload.is_a?(Hash)

          msg = update_message(payload)
          return inbound_from_message(msg, payload) if msg.is_a?(Hash)

          callback = field(payload, :callback_query)
          return inbound_from_callback(callback, payload) if callback.is_a?(Hash)
          return inbound_from_inline(field(payload, :inline_query), payload) if inline_query?(payload)

          raise 'Telegram inbound payload did not match a supported update variant.'
        end

        private

        def update_message(payload)
          coalesce(field(payload, :message), field(payload, :edited_message),
                   field(payload, :channel_post), field(payload, :edited_channel_post))
        end

        def call_bot_api(bot_method, body)
          url = "#{@api_base_url}/bot#{@bot_token}/#{bot_method}"
          envelope = post_json(url, body, headers: { 'Content-Type' => 'application/json' })
          result = field(envelope, :result)
          raise "Telegram rejected #{bot_method}." unless field(envelope, :ok) == true && !result.nil?

          result
        end

        def inline_query?(payload)
          query = field(payload, :inline_query)
          query.is_a?(Hash) && field(query, :query).is_a?(String)
        end

        def inbound_from_callback(callback, update)
          result = { from: sender_id(field(callback, :from)), channel: 'telegram',
                     payload: update, receivedAt: Time.now.utc }
          result[:text] = field(callback, :data) if field(callback, :data).is_a?(String)
          inner = field(callback, :message)
          tid = inner.is_a?(Hash) ? field(inner, :message_thread_id) : nil
          result[:thread_id] = tid.to_s if tid.is_a?(Numeric)
          result
        end

        def inbound_from_inline(inline, update)
          { from: sender_id(field(inline, :from)), channel: 'telegram',
            text: field(inline, :query), payload: update, receivedAt: Time.now.utc }
        end
      end
    end
  end
end
