# frozen_string_literal: true

require 'base64'
require_relative '../../emails'

module Molecule
  module Providers
    module EmailsInbound
      # Dispatches inbound-email replies through the bonded outbound Molecule::Emails transport.
      module ReplyBridge
        private

        def reply_via_emails_bond(email, reply)
          from_address = resolve_reply_from(email, reply)
          headers = build_reply_headers(email, reply)
          message = build_reply_message(email, reply, from_address, headers)
          result = Molecule::Emails.send_mail(**message)
          { id: field(result, :messageId) || '' }
        end

        def resolve_reply_from(email, reply)
          to_list = field(email, :to) || []
          from = field(reply, :from) || (to_list.empty? ? nil : to_list.first)
          return from if from

          raise 'Cannot dispatch inbound reply: no `from` address was supplied and ' \
                'the original email has no recipient to fall back to.'
        end

        def build_reply_headers(email, reply)
          headers = {}
          mid = field(email, :messageId)
          if present?(mid)
            headers['In-Reply-To'] = "<#{mid}>"
            refs = (field(email, :references) || []).dup << mid
            headers['References'] = refs.map { |id| "<#{id}>" }.join(' ')
          end
          reply_headers = field(reply, :headers)
          reply_headers.is_a?(Hash) ? headers.merge(reply_headers.transform_keys(&:to_s)) : headers
        end

        def build_reply_message(email, reply, from_address, headers)
          msg = { from: from_address, to: field(email, :from), subject: reply_subject(email, reply) }
          msg[:text] = field(reply, :textBody) unless field(reply, :textBody).nil?
          msg[:html] = field(reply, :htmlBody) unless field(reply, :htmlBody).nil?
          attach_reply_files(msg, field(reply, :attachments))
          msg[:headers] = headers unless headers.empty?
          msg
        end

        def reply_subject(email, reply)
          subject = field(reply, :subject)
          subject.nil? ? "Re: #{field(email, :subject)}" : subject
        end

        def attach_reply_files(msg, attachments)
          return unless attachments.is_a?(Array) && !attachments.empty?

          msg[:attachments] = attachments.map do |att|
            entry = { filename: field(att, :name), content: Base64.decode64(field(att, :contentBase64).to_s),
                      contentType: field(att, :contentType) }
            cid = field(att, :contentId)
            entry[:cid] = cid unless cid.nil?
            entry
          end
        end
      end
    end
  end
end
