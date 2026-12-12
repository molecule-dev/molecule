# frozen_string_literal: true

require_relative 'support'
require_relative 'discord_payloads'

module Molecule
  module Providers
    module Channels
      # Discord REST outbound messaging and Ed25519 interaction webhook verification.
      class Discord
        include Support
        include DiscordPayloads

        LABEL = 'Discord'
        DEFAULT_API_BASE = 'https://discord.com/api/v10'
        DEFAULT_TIMEOUT_MS = 10_000
        ED25519_DER_PREFIX = ['302a300506032b6570032100'].pack('H*').freeze
        FEATURES = { text: true, buttons: true, attachments: true, threads: true, signedWebhooks: true }.freeze

        def initialize(**config)
          @bot_token = config_value(config, %i[botToken bot_token], env_key: 'CHANNEL_DISCORD_BOT_TOKEN')
          @public_key_hex = config_value(config, %i[publicKey public_key], env_key: 'CHANNEL_DISCORD_PUBLIC_KEY')
          @api_base_url = config_value(config, %i[apiBaseUrl api_base_url], default: DEFAULT_API_BASE)
          @rest = config[:rest]
          @timeout_ms = config_value(config, %i[timeoutMs timeout_ms], default: DEFAULT_TIMEOUT_MS)
        end

        def name = 'discord'
        def list_supported_features = FEATURES

        def send_message(to, message)
          validate_send_config!(to)
          response = dispatch("/channels/#{Molecule::HTTP.encode(to)}/messages", build_outbound_body(message))
          timestamp = field(response, :timestamp)
          delivered = present?(timestamp) ? Time.parse(timestamp.to_s).utc : Time.now.utc
          { messageId: field(response, :id) || '', deliveredAt: delivered }
        end

        def verify_webhook_signature(headers, body)
          sig_hex, timestamp = signature_inputs(headers)
          return false unless valid_hex_pair?(sig_hex, timestamp)

          key = OpenSSL::PKey.read([ED25519_DER_PREFIX, [@public_key_hex].pack('H*')].join)
          key.verify(nil, [sig_hex].pack('H*'), [timestamp.b, body.to_s.b].join)
        rescue StandardError
          false
        end

        def parse_inbound(payload)
          raise 'Discord inbound payload must be an object.' unless payload.is_a?(Hash)

          result = { from: extract_user_id(payload), channel: 'discord', payload:, receivedAt: Time.now.utc }
          populate_inbound(result, payload)
        end

        private

        def validate_send_config!(recipient)
          raise 'Discord channel ID is required.' unless present?(recipient)
          return if present?(@bot_token) || @rest

          raise 'Discord bot token not configured. Set CHANNEL_DISCORD_BOT_TOKEN or provide a REST client.'
        end

        def populate_inbound(result, payload)
          text = extract_inbound_text(payload)
          result[:text] = text unless text.nil?
          attachments = normalise_attachments(dig_field(payload, :message, :attachments))
          result[:attachments] = attachments unless attachments.empty?
          channel_id = coalesce(dig_field(payload, :channel, :id), field(payload, :channel_id), '')
          result[:thread_id] = channel_id if present?(channel_id)
          result
        end

        def dispatch(route, body)
          return @rest.post(route, body:) if @rest

          headers = { 'Authorization' => "Bot #{@bot_token}", 'Content-Type' => 'application/json' }
          post_json("#{@api_base_url}#{route}", body, headers:)
        end

        def signature_inputs(headers)
          return [nil, nil] unless present?(@public_key_hex)

          [lookup_header(headers, 'x-signature-ed25519')&.strip, lookup_header(headers, 'x-signature-timestamp')]
        end

        def valid_hex_pair?(sig_hex, timestamp)
          present?(sig_hex) && present?(timestamp) &&
            /\A[0-9a-fA-F]{128}\z/.match?(sig_hex) && /\A[0-9a-fA-F]{64}\z/.match?(@public_key_hex)
        end
      end
    end
  end
end
