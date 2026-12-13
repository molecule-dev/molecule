# frozen_string_literal: true

require 'mail'

module Molecule
  module Providers
    module EmailsInbound
      # Header formatting helpers included by SesMime.
      module SesMimeHeaders
        ADDRESS_HEADERS = %w[from to cc bcc reply-to].freeze

        private

        def mime_header_value(name, hdr)
          return format_address_field(hdr) if ADDRESS_HEADERS.include?(name)
          return parse_references_header(hdr) if name == 'references'

          hdr.decoded.to_s
        end

        def parse_references_header(hdr)
          refs = split_references(hdr.decoded.to_s)
          refs.length == 1 ? refs.first : refs
        end

        def append_mime_header(out, name, value)
          if out[name].is_a?(Array)
            out[name] << value
          elsif out.key?(name)
            out[name] = [out[name], value]
          else
            out[name] = value
          end
        end

        def format_address_field(hdr)
          return '' unless hdr

          target = hdr.respond_to?(:field) ? hdr.field : hdr
          addrs = target.respond_to?(:addrs) ? target.addrs : nil
          return hdr.decoded.to_s unless addrs.is_a?(Array) && !addrs.empty?

          addrs.map { |addr| format_single_address(addr) }.join(', ')
        end

        def format_single_address(addr)
          present?(addr.display_name) ? "#{addr.display_name.inspect} <#{addr.address}>" : addr.address
        end
      end

      # RFC 822 MIME parser matching mailparser's InboundEmail normalization for AWS SES.
      module SesMime
        include SesMimeHeaders

        SKIP_HEADERS = %w[date content-type content-disposition].freeze

        def parse_raw_mime_content(raw, **overrides)
          mail = Mail.read_from_string(raw.to_s)
          email = base_mime_email(mail)
          populate_mime_bodies(email, mail)
          populate_mime_extras(email, mail)
          email.merge(overrides)
        end

        private

        def base_mime_email(mail)
          mid = unwrap_message_id(mail.message_id)
          { id: mid || "ses-#{(Time.now.to_f * 1000).to_i}", from: format_address_field(mail[:from]),
            to: Array(mail.to), subject: mail.subject.to_s, headers: extract_mime_headers(mail),
            receivedAt: mime_received_at(mail) }
        end

        def mime_received_at(mail)
          mail.date ? mail.date.to_time.utc : Time.now.utc
        end

        def populate_mime_bodies(email, mail)
          return populate_multipart_bodies(email, mail) if mail.multipart?

          decoded = mail.body.decoded.to_s.gsub("\r\n", "\n")
          email[mail.mime_type == 'text/html' ? :htmlBody : :textBody] = decoded unless decoded.empty?
        end

        def populate_multipart_bodies(email, mail)
          text_part = find_body_part(mail, 'text/plain')
          html_part = find_body_part(mail, 'text/html')
          email[:textBody] = text_part.body.decoded.to_s.gsub("\r\n", "\n") if text_part
          email[:htmlBody] = html_part.body.decoded.to_s.gsub("\r\n", "\n") if html_part
        end

        def find_body_part(part, mime)
          part.parts.each do |child|
            next if child.attachment?
            return child if !child.multipart? && child.mime_type == mime

            found = find_body_part(child, mime) if child.multipart?
            return found if found
          end
          nil
        end

        def populate_mime_extras(email, mail)
          cc = Array(mail.cc)
          email[:cc] = cc unless cc.empty?
          atts = extract_mime_attachments(mail)
          email[:attachments] = atts unless atts.empty?
          populate_mime_threading(email, mail)
        end

        def populate_mime_threading(email, mail)
          mid = unwrap_message_id(mail.message_id)
          email[:messageId] = mid if present?(mid)
          unwrapped = unwrap_in_reply_to(mail.in_reply_to)
          email[:inReplyTo] = unwrapped if present?(unwrapped)
          refs = extract_mime_references(mail)
          email[:references] = refs unless refs.empty?
        end

        def unwrap_in_reply_to(in_reply)
          unwrap_message_id(in_reply.is_a?(Array) ? in_reply.first : in_reply)
        end

        def extract_mime_references(mail)
          tokens = Array(mail.references).flat_map { |ref| split_references(ref.to_s) }
          tokens.map { |ref| unwrap_message_id(ref) || ref }
        end

        def extract_mime_attachments(mail)
          mail.attachments.map { |part| build_mime_attachment(part) }
        end

        def build_mime_attachment(part)
          bytes = part.body.decoded.to_s.b
          cid = part.content_id ? unwrap_message_id(part.content_id) : nil
          att = { name: non_empty(part.filename, 'attachment'),
                  contentType: non_empty(part.mime_type, 'application/octet-stream'),
                  contentBase64: Base64.strict_encode64(bytes), sizeBytes: bytes.bytesize }
          att[:contentId] = cid if present?(cid)
          att
        end

        def non_empty(value, fallback) = present?(value) ? value : fallback

        def extract_mime_headers(mail)
          mail.header_fields.each_with_object({}) do |hdr, out|
            name = hdr.name.downcase
            next if SKIP_HEADERS.include?(name)

            append_mime_header(out, name, mime_header_value(name, hdr))
          end
        end
      end
    end
  end
end
