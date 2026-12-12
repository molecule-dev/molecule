# frozen_string_literal: true

require_relative 'support'
require_relative 'slack_payloads'

module Molecule
  module Providers
    module Channels
      # Slack chat.postMessage delivery and v0 HMAC-SHA256 webhook signature verification.
      class Slack
        include Support
        include SlackPayloads

        DEFAULT_TOLERANCE_SECONDS = 300
        POST_MESSAGE_URL = 'https://slack.com/api/chat.postMessage'
        FEATURES = { text: true, buttons: true, attachments: true, threads: true, signedWebhooks: true }.freeze

        def initialize(**config)
          @bot_token = config_value(config, %i[botToken bot_token], env_key: 'SLACK_BOT_TOKEN')
          @signing_secret = config_value(config, %i[signingSecret signing_secret], env_key: 'SLACK_SIGNING_SECRET')
          @tolerance = config_value(config, %i[signatureToleranceSeconds signature_tolerance_seconds],
                                    default: DEFAULT_TOLERANCE_SECONDS)
          @web_client = config_value(config, %i[webClient web_client])
        end

        def name = 'slack'
        def list_supported_features = FEATURES.dup

        def send_message(to, message)
          response = post_message(build_post_message_args(to, message))
          raise 'Slack rejected chat.postMessage.' unless field(response, :ok)

          ts = field(response, :ts)
          raise 'Slack chat.postMessage response missing ts' unless ts.is_a?(String) && !ts.empty?

          seconds = Float(ts, exception: false)
          { messageId: ts, deliveredAt: seconds&.finite? ? time_from_ms_float(seconds) : Time.now.utc }
        end

        def verify_webhook_signature?(headers, body)
          return false unless present?(@signing_secret)

          sig = lookup_header(headers, 'x-slack-signature')
          ts_raw = lookup_header(headers, 'x-slack-request-timestamp')
          return false unless present?(sig) && fresh_timestamp?(ts_raw)

          digest = OpenSSL::HMAC.hexdigest('SHA256', @signing_secret, ["v0:#{ts_raw}:".b, body.to_s.b].join)
          secure_equal?("v0=#{digest}", sig)
        end
        alias verify_webhook_signature verify_webhook_signature?

        def parse_inbound(payload)
          return parse_slash_command(parse_url_encoded(payload), payload) if payload.is_a?(String)
          raise 'Slack parseInbound: payload is not an object' unless payload.is_a?(Hash)
          return parse_slash_command(payload, payload) if slash_object?(payload)
          return parse_event_callback(field(payload, :event), payload) if event_callback?(payload)

          raise 'Slack parseInbound: unrecognised payload shape'
        end

        private

        def slash_object?(payload)
          field(payload, :command).is_a?(String) && field(payload, :user_id).is_a?(String)
        end

        def event_callback?(payload)
          field(payload, :type) == 'event_callback' && field(payload, :event).is_a?(Hash)
        end

        def fresh_timestamp?(ts_raw)
          ts_raw.is_a?(String) && /\A\d{1,20}\z/.match?(ts_raw) && (Time.now.to_i - ts_raw.to_i).abs <= @tolerance
        end

        def post_message(args)
          return call_client(args) if @web_client

          unless present?(@bot_token)
            raise 'Slack channel provider requires a bot token. Set config.botToken or SLACK_BOT_TOKEN.'
          end

          call_http_post_message(args)
        end

        def call_client(args)
          @web_client.chat.post_message(args)
        rescue StandardError => e
          raise_slack_error(e)
        end

        def call_http_post_message(args)
          headers = { 'Authorization' => "Bearer #{@bot_token}", 'Content-Type' => 'application/json' }
          response = Molecule::HTTP.post(POST_MESSAGE_URL, args, headers:, responseType: 'text')
          JSON.parse(response[:data].to_s, symbolize_names: true)
        rescue StandardError => e
          raise_slack_error(e)
        end

        def raise_slack_error(error)
          code = error.respond_to?(:code) ? error.code : nil
          raise 'Slack rejected chat.postMessage.', cause: nil if code == 'slack_webapi_platform_error'

          status = slack_error_status(error, code)
          if status.is_a?(Integer) && (400..599).cover?(status)
            raise "Slack channel request returned HTTP #{status}.", cause: nil
          end

          raise "Slack channel request failed (#{error_type_name(error)}).", cause: nil
        end

        def slack_error_status(error, code)
          return 429 if code == 'slack_webapi_rate_limited_error'
          return error.status_code if error.respond_to?(:status_code)

          error.response[:status] if error.is_a?(Molecule::HTTP::Error) && error.response
        end
      end
    end
  end
end
