# frozen_string_literal: true

module Molecule
  module Providers
    module EmailsInbound
      # Payload validation, normalization, and Svix parsing helpers for AgentMail.
      module AgentMailParsing
        INBOUND_EVENT_PREFIX = 'message.received'
        WEBHOOK_SECRET_PREFIX = 'whsec_'
        SIGNATURE_VERSION = 'v1'

        private

        def decode_webhook_secret(secret)
          encoded = secret.strip.delete_prefix(WEBHOOK_SECRET_PREFIX)
          Base64.decode64(encoded)
        end

        def parse_signature_header(value)
          return [] unless present?(value)

          value.split(/\s+/).filter_map do |entry|
            sep = entry.index(',')
            next unless sep&.positive?

            sig = entry[(sep + 1)..]
            sig if entry[0...sep] == SIGNATURE_VERSION && !sig.empty?
          end
        end

        def safe_equal_base64?(left, right)
          left_bytes = Base64.decode64(left)
          right_bytes = Base64.decode64(right)
          !left_bytes.empty? && left_bytes.bytesize == right_bytes.bytesize &&
            OpenSSL.fixed_length_secure_compare(left_bytes, right_bytes)
        end

        def validate_inbound_event(parsed)
          raise 'AgentMail webhook payload is not a JSON object.' unless parsed.is_a?(Hash)

          event_type = field(parsed, :event_type)
          raise 'AgentMail webhook payload has no `event_type`.' unless event_type.is_a?(String) && !event_type.empty?

          validate_event_type!(event_type)
          message = field(parsed, :message)
          validate_message_ids!(message)
          message
        end

        def validate_event_type!(event_type)
          return if event_type.start_with?(INBOUND_EVENT_PREFIX)

          raise "AgentMail event \"#{event_type}\" is not an inbound message — register this webhook URL for " \
                '`message.received` (and, if wanted, its .spam/.blocked/.unauthenticated variants) only.'
        end

        def validate_message_ids!(message)
          valid = message.is_a?(Hash) && non_empty_str?(field(message, :inbox_id)) &&
                  non_empty_str?(field(message, :message_id))
          return if valid

          raise 'AgentMail webhook payload has no `message` with string `inbox_id` and `message_id`.'
        end

        def non_empty_str?(value)
          value.is_a?(String) && !value.empty?
        end

        def normalize_address_list(value)
          raw = value.is_a?(Array) ? value : [value]
          raw.filter_map do |entry|
            next unless entry.is_a?(String)

            trimmed = entry.strip
            trimmed unless trimmed.empty?
          end
        end

        def lowercase_header_map(value)
          return {} unless value.is_a?(Hash)

          value.each_with_object({}) do |(name_raw, val_raw), out|
            values = extract_header_strings(val_raw)
            append_header_values(out, name_raw.to_s.downcase, values)
          end
        end

        def extract_header_strings(val_raw)
          return val_raw.grep(String) if val_raw.is_a?(Array)

          val_raw.is_a?(String) ? [val_raw] : []
        end

        def append_header_values(out, name, values)
          values.each do |entry|
            if out[name].is_a?(Array)
              out[name] << entry
            elsif out.key?(name)
              out[name] = [out[name], entry]
            else
              out[name] = entry
            end
          end
        end

        def parse_timestamp(value)
          return unless non_empty_str?(value)

          Time.iso8601(value).utc
        rescue ArgumentError
          nil
        end

        def to_inbound_attachment(meta, content_base64)
          att = { name: attachment_name(meta), contentType: attachment_content_type(meta),
                  contentBase64: content_base64 }
          size = field(meta, :size)
          att[:sizeBytes] = size if size.is_a?(Numeric) && size.finite?
          cid = field(meta, :content_id)
          att[:contentId] = cid if non_empty_str?(cid)
          att
        end

        def attachment_name(meta)
          filename = field(meta, :filename)
          non_empty_str?(filename) ? filename : field(meta, :attachment_id)
        end

        def attachment_content_type(meta)
          content_type = field(meta, :content_type)
          non_empty_str?(content_type) ? content_type : 'application/octet-stream'
        end
      end
    end
  end
end
