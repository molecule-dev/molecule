# frozen_string_literal: true

module Molecule
  module Providers
    module EmailsInbound
      # Inbound email assembly and outbound reply builders for AgentMail.
      module AgentMailBuilder
        private

        def build_inbound_email(message, inbox_id, msg_id)
          raw_from = coalesce(field(message, :from), field(message, :from_))
          email = { id: msg_id, from: normalize_address_list(raw_from).first || '',
                    to: normalize_address_list(field(message, :to)),
                    subject: string_or_nil(field(message, :subject)) || '',
                    headers: lowercase_header_map(field(message, :headers)),
                    receivedAt: extract_received_at(message) }
          populate_optional_fields(email, message, inbox_id, msg_id)
        end

        def extract_received_at(message)
          parse_timestamp(field(message, :timestamp)) ||
            parse_timestamp(field(message, :created_at)) || Time.now.utc
        end

        def populate_optional_fields(email, message, inbox_id, msg_id)
          cc = normalize_address_list(field(message, :cc))
          email[:cc] = cc unless cc.empty?
          populate_bodies(email, message)
          attachments = fetch_attachments(message, inbox_id, msg_id)
          email[:attachments] = attachments unless attachments.empty?
          populate_threading(email, message, msg_id)
        end

        def populate_bodies(email, message)
          text = field(message, :text)
          html = field(message, :html)
          email[:textBody] = text if text.is_a?(String)
          email[:htmlBody] = html if html.is_a?(String)
        end

        def populate_threading(email, message, msg_id)
          unwrapped = unwrap_message_id(msg_id)
          email[:messageId] = unwrapped if present?(unwrapped)
          in_reply = unwrap_message_id(field(message, :in_reply_to))
          email[:inReplyTo] = in_reply if present?(in_reply)
          refs = normalize_address_list(field(message, :references)).filter_map { |ref| unwrap_message_id(ref) }
          email[:references] = refs unless refs.empty?
          email
        end

        def fetch_attachments(message, inbox_id, msg_id)
          metas = field(message, :attachments)
          return [] unless metas.is_a?(Array)

          metas.filter_map do |meta|
            next unless meta.is_a?(Hash) && non_empty_str?(field(meta, :attachment_id))

            downloaded = download_attachment(inbox_id, msg_id, field(meta, :attachment_id))
            to_inbound_attachment(meta, Base64.strict_encode64(downloaded[:content]))
          end
        end

        def build_agentmail_reply(email, reply)
          req = {}
          from = field(email, :from).to_s
          req[:to] = from unless from.empty?
          add_agentmail_reply_bodies(req, reply)
          add_agentmail_reply_attachments(req, field(reply, :attachments))
          req
        end

        def add_agentmail_reply_bodies(req, reply)
          req[:text] = field(reply, :textBody) unless field(reply, :textBody).nil?
          req[:html] = field(reply, :htmlBody) unless field(reply, :htmlBody).nil?
          hdrs = field(reply, :headers)
          req[:headers] = hdrs.dup if hdrs.is_a?(Hash) && !hdrs.empty?
        end

        def add_agentmail_reply_attachments(req, attachments)
          return unless attachments.is_a?(Array) && !attachments.empty?

          req[:attachments] = attachments.map do |att|
            entry = { filename: field(att, :name), content_type: field(att, :contentType),
                      content: field(att, :contentBase64) }
            cid = field(att, :contentId)
            entry.merge!(content_id: cid, content_disposition: 'inline') unless cid.nil?
            entry
          end
        end
      end
    end
  end
end
