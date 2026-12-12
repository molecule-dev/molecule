# frozen_string_literal: true

module Molecule
  module Providers
    module EmailsInbound
      # SNS/SES notification JSON parsing and header-only synthesis for AWS SES inbound mail.
      module SesNotification
        SNS_REQUIRED = %i[Type MessageId Message Timestamp Signature SigningCertURL SignatureVersion].freeze
        CONFIRMATION_TYPES = %w[SubscriptionConfirmation UnsubscribeConfirmation].freeze
        COMMON_HEADER_MAP = { 'subject' => 'subject', 'message-id' => 'messageId',
                              'in-reply-to' => 'inReplyTo', 'references' => 'references' }.freeze

        private

        def sns_payload?(value)
          value.is_a?(Hash) && SNS_REQUIRED.all? { |key| field(value, key).is_a?(String) }
        end

        def parse_sns_payload!(body)
          parsed = parse_json_body(body)
          raise 'SES inbound webhook body is not an SNS notification payload.' unless sns_payload?(parsed)

          parsed
        rescue JSON::ParserError
          raise 'SES inbound webhook body is not valid JSON.'
        end

        def synthetic_confirmation(parsed, type)
          hdrs = {}
          sub_url = field(parsed, :SubscribeURL)
          hdrs['x-sns-subscribe-url'] = sub_url if sub_url.is_a?(String)
          { id: field(parsed, :MessageId), from: '', to: [], subject: "__sns:#{type}",
            headers: hdrs, receivedAt: Time.parse(field(parsed, :Timestamp)).utc }
        end

        def parse_ses_notification(parsed)
          ses_msg = parse_ses_json!(field(parsed, :Message))
          mail = ses_msg['mail']
          received = Time.parse(mail['timestamp'].to_s).utc
          ses_id = mail['messageId']
          return parse_embedded_mime(ses_msg['content'], ses_id, received) if present?(ses_msg['content'])

          synthesize_from_ses_mail(mail, ses_id, received)
        end

        def parse_ses_json!(raw)
          msg = JSON.parse(raw)
          valid = msg.is_a?(Hash) && msg['mail'].is_a?(Hash)
          raise 'SES inbound notification is missing the `mail` field.' unless valid

          msg
        rescue JSON::ParserError
          raise 'SES inbound notification `Message` is not valid JSON.'
        end

        def parse_embedded_mime(content_b64, ses_id, received)
          email = parse_raw_mime_content(Base64.decode64(content_b64), id: ses_id, receivedAt: received)
          email[:messageId] = ses_id unless present?(email[:messageId])
          email
        end

        def synthesize_from_ses_mail(mail, ses_id, received)
          common = mail['commonHeaders'].is_a?(Hash) ? mail['commonHeaders'] : {}
          email = { id: ses_id, from: ses_sender(common, mail), to: ses_recipients(common, mail),
                    subject: common['subject'].is_a?(String) ? common['subject'] : '',
                    headers: headers_from_ses_mail(mail), receivedAt: received }
          populate_ses_optional(email, common, ses_id)
        end

        def ses_sender(common, mail)
          common['from'].is_a?(Array) && !common['from'].empty? ? common['from'].first : (mail['source'] || '')
        end

        def ses_recipients(common, mail)
          return common['to'].dup if common['to'].is_a?(Array) && !common['to'].empty?

          mail['destination'].is_a?(Array) ? mail['destination'].dup : []
        end

        def populate_ses_optional(email, common, ses_id)
          cc = common['cc']
          email[:cc] = cc.dup if cc.is_a?(Array) && !cc.empty?
          email[:messageId] = unwrap_message_id(common['messageId']) || ses_id
          populate_ses_threading(email, common)
        end

        def populate_ses_threading(email, common)
          in_reply = unwrap_message_id(common['inReplyTo'])
          email[:inReplyTo] = in_reply if present?(in_reply)
          refs = split_references(common['references']).map { |ref| unwrap_message_id(ref) || ref }
          email[:references] = refs unless refs.empty?
          email
        end

        def headers_from_ses_mail(mail)
          out = collect_ses_raw_headers(mail['headers'])
          fill_common_headers(out, mail['commonHeaders'])
          out
        end

        def collect_ses_raw_headers(raw_headers)
          return {} unless raw_headers.is_a?(Array)

          raw_headers.each_with_object({}) do |hdr, out|
            next unless hdr.is_a?(Hash) && hdr['name'].is_a?(String) && hdr['value'].is_a?(String)

            append_mime_header(out, hdr['name'].downcase, hdr['value'])
          end
        end

        def fill_common_headers(out, common)
          return unless common.is_a?(Hash)

          COMMON_HEADER_MAP.each do |dest, src|
            out[dest] = common[src] if common[src].is_a?(String) && !out.key?(dest)
          end
        end
      end
    end
  end
end
