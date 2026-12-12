# frozen_string_literal: true

require 'uri'

module Molecule
  module Providers
    module EmailsInbound
      # Form, address-list, header, attachment, and fallback-id parsing helpers for Mailgun Routes.
      module MailgunParsing
        private

        def parse_form_body(body)
          if body.is_a?(String)
            return URI.decode_www_form(body, Encoding::UTF_8).each_with_object({}) do |(key, val), out|
              out[key] = val unless out.key?(key)
            end
          end
          return {} unless body.is_a?(Hash)

          body.each_with_object({}) { |(key, val), out| out[key.to_s] = val.to_s unless val.nil? }
        end

        def split_address_list(value)
          return [] unless present?(value)

          state = { depth: 0, quoted: false, current: +'', out: [] }
          value.each_char.with_index { |char, idx| process_addr_char(state, value, char, idx) }
          flush_addr_token(state)
          state[:out]
        end

        def process_addr_char(state, value, char, idx)
          if char == '"' && (idx.zero? || value[idx - 1] != '\\')
            state[:quoted] = !state[:quoted]
            return state[:current] << char
          end
          return state[:current] << char if state[:quoted]

          route_unquoted_char(state, char)
        end

        def route_unquoted_char(state, char)
          case char
          when '<' then state[:depth] += 1
          when '>' then state[:depth] = [0, state[:depth] - 1].max
          when ',' then return flush_addr_token(state) if state[:depth].zero?
          end
          state[:current] << char
        end

        def flush_addr_token(state)
          trimmed = state[:current].strip
          state[:out] << trimmed unless trimmed.empty?
          state[:current] = +''
        end

        def parse_mailgun_message_headers(raw)
          return {} unless present?(raw)

          parsed = JSON.parse(raw)
          return {} unless parsed.is_a?(Array)

          collect_header_tuples(parsed)
        rescue JSON::ParserError
          {}
        end

        def collect_header_tuples(tuples)
          tuples.each_with_object({}) do |entry, out|
            next unless entry.is_a?(Array) && entry.length >= 2
            next unless entry[0].is_a?(String) && entry[1].is_a?(String)

            append_tuple_header(out, entry[0].downcase, entry[1])
          end
        end

        def append_tuple_header(out, name, value)
          if out[name].is_a?(Array)
            out[name] << value
          elsif out.key?(name)
            out[name] = [out[name], value]
          else
            out[name] = value
          end
        end

        def parse_form_attachments(fields)
          count = fields['attachment-count'].to_i
          return [] unless count.positive?

          (1..count).filter_map { |idx| parse_single_attachment(fields["attachment-#{idx}"], idx) }
        end

        def parse_single_attachment(raw, idx)
          return unless present?(raw)

          parsed = JSON.parse(raw)
          return unless parsed.is_a?(Hash)

          build_form_attachment(parsed, idx)
        rescue JSON::ParserError
          nil
        end

        def build_form_attachment(parsed, idx)
          att = { name: str_field(parsed, 'name', "attachment-#{idx}"),
                  contentType: str_field(parsed, 'content-type', 'application/octet-stream'),
                  contentBase64: str_field(parsed, 'content', '') }
          att[:sizeBytes] = parsed['size'] if parsed['size'].is_a?(Numeric)
          att[:contentId] = parsed['content-id'] if parsed['content-id'].is_a?(String)
          att
        end

        def str_field(hash, key, fallback) = hash[key].is_a?(String) ? hash[key] : fallback

        def derive_stable_fallback_id(from, date_header, subject)
          digest = OpenSSL::Digest::SHA256.hexdigest("#{from}\0#{date_header}\0#{subject}")
          "mailgun-#{digest[0, 32]}"
        end
      end
    end
  end
end
