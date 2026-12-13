# frozen_string_literal: true

require_relative 'support'
require_relative 'reply_bridge'
require_relative 'mailgun_parsing'

module Molecule
  module Providers
    module EmailsInbound
      # Mailgun Routes inbound-email provider with HMAC-SHA256 verification and replay protection.
      class Mailgun
        include Support
        include ReplyBridge
        include MailgunParsing

        def supports_reply? = true
        alias supports_reply supports_reply?

        def verify_signature?(_headers, body)
          signing_key = webhook_signing_key
          fields = parse_form_body(body)
          timestamp, token, signature = fields.values_at('timestamp', 'token', 'signature')
          return false unless present?(timestamp) && present?(token) && present?(signature)
          return false unless fresh_mailgun_timestamp?(timestamp)

          expected = OpenSSL::HMAC.hexdigest('SHA256', signing_key, "#{timestamp}#{token}")
          safe_equal_hex?(expected, signature.downcase)
        end
        alias verify_signature verify_signature?

        def parse_webhook_payload(_headers, body)
          fields = parse_form_body(body)
          msg_headers = parse_mailgun_message_headers(fields['message-headers'])
          message_id = unwrap_message_id(fields['Message-Id'] || fields['message-id'])
          email = build_base_email(fields, msg_headers, message_id)
          populate_mailgun_extras(email, fields, message_id)
        end

        def reply_to(email, reply)
          reply_via_emails_bond(email, reply)
        end

        private

        def webhook_signing_key
          key = ENV.fetch('MAILGUN_WEBHOOK_SIGNING_KEY', nil)
          key = ENV.fetch('MAILGUN_API_KEY', nil) unless present?(key)
          return key if present?(key)

          Molecule::Secrets.register_package('@molecule/api-emails-inbound-mailgun')
          raise Molecule::Secrets.config_not_configured_error('MAILGUN_API_KEY', 'inbound email')
        end

        def fresh_mailgun_timestamp?(timestamp)
          return false unless /\A\s*[+-]?\d+/.match?(timestamp)

          (Time.now.to_i - timestamp.to_i).abs <= replay_window_seconds('MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS')
        end

        def safe_equal_hex?(expected, provided)
          return false unless expected.length == provided.length && /\A[0-9a-f]+\z/.match?(provided)

          OpenSSL.fixed_length_secure_compare([expected].pack('H*'), [provided].pack('H*'))
        end

        def build_base_email(fields, msg_headers, message_id)
          from = coalesce(fields['From'], fields['from'], fields['sender'], '')
          subject = coalesce(fields['Subject'], fields['subject'], '')
          date_header = Array(msg_headers['date']).first
          { id: message_id || derive_stable_fallback_id(from, date_header, subject),
            from:, to: mailgun_recipients(fields), subject:, headers: msg_headers,
            receivedAt: parse_mailgun_timestamp(fields['timestamp']) }
        end

        def mailgun_recipients(fields) = split_address_list(coalesce(fields['To'], fields['to'], fields['recipient']))

        def parse_mailgun_timestamp(raw)
          present?(raw) && /\A\s*[+-]?\d+/.match?(raw) ? Time.at(raw.to_i).utc : Time.now.utc
        end

        def populate_mailgun_extras(email, fields, message_id)
          cc = split_address_list(coalesce(fields['Cc'], fields['cc']))
          email[:cc] = cc unless cc.empty?
          populate_mailgun_bodies(email, fields)
          populate_mailgun_threading(email, fields, message_id)
        end

        def populate_mailgun_bodies(email, fields)
          email[:textBody] = fields['body-plain'] if fields.key?('body-plain')
          email[:htmlBody] = fields['body-html'] if fields.key?('body-html')
          attachments = parse_form_attachments(fields)
          email[:attachments] = attachments unless attachments.empty?
        end

        def populate_mailgun_threading(email, fields, message_id)
          email[:messageId] = message_id if present?(message_id)
          in_reply_to = unwrap_message_id(coalesce(fields['In-Reply-To'], fields['in-reply-to']))
          email[:inReplyTo] = in_reply_to if present?(in_reply_to)
          refs = extract_mailgun_references(fields)
          email[:references] = refs unless refs.empty?
          email
        end

        def extract_mailgun_references(fields)
          raw = coalesce(fields['References'], fields['references'])
          split_references(raw).map { |ref| unwrap_message_id(ref) || ref }
        end
      end
    end
  end
end
