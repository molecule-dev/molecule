# frozen_string_literal: true

require_relative 'support'
require_relative 'agentmail_api'
require_relative 'agentmail_parsing'
require_relative 'agentmail_builder'

module Molecule
  module Providers
    module EmailsInbound
      # AgentMail inbound-email provider with Svix signature verification, API hydration, and reply dispatch.
      class AgentMail
        include Support
        include AgentMailApi
        include AgentMailParsing
        include AgentMailBuilder

        INBOX_MEMO_LIMIT = 1000
        ApiError = AgentMailApi::ApiError

        def initialize
          @inbox_by_email_id = {}
        end

        def supports_reply? = true
        alias supports_reply supports_reply?
        def reset_inbox_memo = @inbox_by_email_id.clear

        def verify_signature(headers, body)
          secret = webhook_secret
          id, timestamp, sig_header = svix_headers(headers)
          return false unless present?(id) && fresh_svix_timestamp?(timestamp) && present?(sig_header)

          key = decode_webhook_secret(secret)
          return false if key.empty?

          expected = svix_digest(key, id, timestamp, body)
          parse_signature_header(sig_header).any? { |candidate| safe_equal_base64?(expected, candidate) }
        end

        def parse_webhook_payload(_headers, body)
          message = validate_inbound_event(parse_agentmail_json(body))
          inbox_id = field(message, :inbox_id)
          msg_id = field(message, :message_id)
          verify_configured_inbox!(inbox_id)
          hydrated = hydrate_message(message, inbox_id, msg_id)
          email = build_inbound_email(hydrated, inbox_id, msg_id)
          remember_inbox(email[:id], inbox_id)
          email
        end

        def reply_to(email, reply)
          email_id = field(email, :id)
          inbox_id = resolve_inbox_id(email_id)
          result = agentmail_request('POST', "#{message_path(inbox_id, email_id)}/reply",
                                     build_agentmail_reply(email, reply))
          { id: field(result, :message_id) }
        end

        private

        def webhook_secret
          secret = ENV.fetch('AGENTMAIL_WEBHOOK_SECRET', nil)
          return secret if present?(secret)

          Molecule::Secrets.register_package('@molecule/api-emails-inbound-agentmail')
          raise Molecule::Secrets.config_not_configured_error('AGENTMAIL_WEBHOOK_SECRET', 'inbound email')
        end

        def configured_inbox_id
          raw = ENV.fetch('AGENTMAIL_INBOX_ID', nil)&.strip
          raw if present?(raw)
        end

        def svix_headers(headers)
          [header_value(headers, 'svix-id') || header_value(headers, 'webhook-id'),
           header_value(headers, 'svix-timestamp') || header_value(headers, 'webhook-timestamp'),
           header_value(headers, 'svix-signature') || header_value(headers, 'webhook-signature')]
        end

        def fresh_svix_timestamp?(timestamp)
          return false unless timestamp.is_a?(String) && /\A\d+\z/.match?(timestamp)

          (Time.now.to_i - timestamp.to_i).abs <= replay_window_seconds('AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS')
        end

        def svix_digest(key, id, timestamp, body)
          signed = ["#{id}.#{timestamp}.".b, body.to_s.b].join
          Base64.strict_encode64(OpenSSL::HMAC.digest('SHA256', key, signed))
        end

        def parse_agentmail_json(body)
          parse_json_body(body)
        rescue JSON::ParserError
          raise 'AgentMail webhook body is not valid JSON.'
        end

        def verify_configured_inbox!(inbox_id)
          expected = configured_inbox_id
          return if expected.nil? || inbox_id == expected

          raise "AgentMail webhook is for inbox \"#{inbox_id}\", not the configured AGENTMAIL_INBOX_ID — " \
                'scope the webhook to this inbox (inbox_ids on the webhook) or unset AGENTMAIL_INBOX_ID.'
        end

        def hydrate_message(message, inbox_id, msg_id)
          return message if field(message, :text).is_a?(String) || field(message, :html).is_a?(String)

          full = agentmail_request('GET', message_path(inbox_id, msg_id))
          message.transform_keys(&:to_s).merge(full).merge('inbox_id' => inbox_id, 'message_id' => msg_id)
        end

        def remember_inbox(email_id, inbox_id)
          @inbox_by_email_id.shift if @inbox_by_email_id.size >= INBOX_MEMO_LIMIT
          @inbox_by_email_id[email_id] = inbox_id
        end

        def resolve_inbox_id(email_id)
          inbox_id = configured_inbox_id || @inbox_by_email_id[email_id]
          return inbox_id if inbox_id

          raise "Cannot reply to AgentMail message #{email_id}: its inbox is unknown in this process. " \
                'Set AGENTMAIL_INBOX_ID to the inbox_id that receives mail (required for replies sent from a ' \
                'later request or after a restart).'
        end
      end
    end
  end
end
