# frozen_string_literal: true

require 'json'
require 'openssl'
require 'securerandom'
require 'time'

module Molecule
  module Providers
    module Esign
      # Webhook verification and body unwrapping helpers for HelloSign v3.
      module HelloSignWebhook
        EVENT_TYPE_MAP = {
          'signature_request_signed' => 'signature_request_signed',
          'signature_request_all_signed' => 'signature_request_all_signed',
          'signature_request_declined' => 'signature_request_declined',
          'signature_request_canceled' => 'signature_request_cancelled',
          'signature_request_cancelled' => 'signature_request_cancelled',
          'signature_request_expired' => 'signature_request_expired'
        }.freeze

        module_function

        def verify_event_hash?(api_key, event_time, event_type, provided_hash)
          expected = OpenSSL::HMAC.hexdigest('SHA256', api_key, "#{event_time}#{event_type}")
          return false unless expected.length == provided_hash.length && /\A[0-9a-fA-F]+\z/.match?(provided_hash)

          OpenSSL.secure_compare([expected].pack('H*'), [provided_hash].pack('H*'))
        end

        def map_event_type(event_type) = EVENT_TYPE_MAP.fetch(event_type.to_s, 'unknown')

        def unwrap_webhook_body(body)
          raise 'HelloSign webhook body is not an object.' unless body.is_a?(Hash)

          raw = body[:json] || body['json']
          return parse_inner_json(raw) if raw.is_a?(String)

          symbolize_deep(body)
        end

        def parse_inner_json(raw)
          parsed = JSON.parse(raw, symbolize_names: true)
          raise 'HelloSign webhook body is not an object.' unless parsed.is_a?(Hash)

          parsed
        end

        def symbolize_deep(value)
          return value.transform_keys(&:to_sym).transform_values { |item| symbolize_deep(item) } if value.is_a?(Hash)
          return value.map { |item| symbolize_deep(item) } if value.is_a?(Array)

          value
        end

        def resolve_signer_email(sig_req, event)
          sigs = sig_req[:signatures] || []
          if event.dig(:event_metadata, :related_signature_id)
            sigs.find { |sig| %w[signed declined].include?(sig[:status_code]) }&.dig(:signer_email_address)
          else
            sigs.first&.dig(:signer_email_address)
          end
        end
      end

      # Request payload builders and response normalizer for HelloSign v3.
      module HelloSignPayload
        SIGNER_STATUS_MAP = {
          'signed' => 'signed', 'declined' => 'declined', 'on_hold' => 'declined',
          'awaiting_signature' => 'pending', 'expired' => 'expired'
        }.freeze

        module_function

        def normalize_request(raw)
          signers = (raw[:signatures] || []).map { |sig| normalize_signer(sig) }
          status = aggregate_status(raw)
          completed_at = signers.filter_map { |sig| sig[:signedAt] }.max
          result = { id: raw[:signature_request_id], status:, signers: }
          result[:signedAt] = completed_at if status == 'signed' && completed_at
          result
        end

        def normalize_signer(sig)
          signed_at = unix_to_iso(sig[:signed_at])
          { name: sig[:signer_name] || '', email: sig[:signer_email_address] || '',
            status: SIGNER_STATUS_MAP.fetch(sig[:status_code].to_s, 'pending'),
            role: sig[:signer_role].to_s.empty? ? nil : sig[:signer_role], signedAt: signed_at }.compact
        end

        def aggregate_status(raw)
          return 'declined' if raw[:is_declined]
          return 'signed' if raw[:is_complete]
          return 'cancelled' if raw[:has_error]

          'awaiting_signatures'
        end

        def unix_to_iso(value)
          return nil unless value.is_a?(Numeric) && (value * 1000).abs <= 8.64e15

          Time.at(value).utc.iso8601(3)
        end

        def build_url_json(input, url)
          signers = input.fetch(:signers).map do |signer|
            { name: signer[:name], email_address: signer[:email], role: signer[:role] }.compact
          end
          { title: input[:title], subject: input[:title], message: input[:message],
            signers:, cc_email_addresses: input[:ccs], file_url: [url] }.compact
        end

        def build_template_json(input, doc)
          fields = doc[:prefill]&.map { |name, value| { name: name.to_s, value: } }
          { template_ids: [doc[:templateId]], title: input[:title], subject: input[:title],
            message: input[:message], signers: template_signers(input.fetch(:signers)),
            cc_email_addresses: input[:ccs], custom_fields: fields }.compact
        end

        def template_signers(signers)
          signers.each_with_index.map do |signer, idx|
            { name: signer[:name], email_address: signer[:email], role: signer[:role] || "Signer #{idx + 1}" }
          end
        end

        def build_multipart(input, content, filename = 'document.pdf')
          boundary = "----MoleculeHelloSign#{SecureRandom.hex(12)}"
          parts = multipart_fields(input).map { |name, value| text_part(boundary, name, value) }
          parts << file_part(boundary, 'file[0]', filename, content)
          ["#{parts.join}--#{boundary}--\r\n".b, "multipart/form-data; boundary=#{boundary}"]
        end

        def multipart_fields(input)
          fields = [['title', input[:title]], ['subject', input[:title]]]
          fields << ['message', input[:message]] unless input[:message].to_s.empty?
          append_all_signers(fields, input)
          fields
        end

        def append_all_signers(fields, input)
          input.fetch(:signers).each_with_index { |signer, idx| append_signer_fields(fields, signer, idx) }
          (input[:ccs] || []).each_with_index { |cc_addr, idx| fields << ["cc_email_addresses[#{idx}]", cc_addr] }
        end

        def append_signer_fields(fields, signer, idx)
          fields << ["signers[#{idx}][name]", signer[:name]]
          fields << ["signers[#{idx}][email_address]", signer[:email]]
          fields << ["signers[#{idx}][role]", signer[:role]] unless signer[:role].to_s.empty?
        end

        def text_part(boundary, name, value)
          "--#{boundary}\r\nContent-Disposition: form-data; name=\"#{name}\"\r\n\r\n#{value}\r\n".b
        end

        def file_part(boundary, name, filename, content)
          header = "--#{boundary}\r\nContent-Disposition: form-data; name=\"#{name}\"; filename=\"#{filename}\"\r\n" \
                   "Content-Type: application/octet-stream\r\n\r\n"
          "#{header.b}#{content.to_s.b}\r\n".b
        end
      end
    end
  end
end
