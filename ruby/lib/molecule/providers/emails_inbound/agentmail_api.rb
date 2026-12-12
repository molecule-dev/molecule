# frozen_string_literal: true

require_relative '../../http'

module Molecule
  module Providers
    module EmailsInbound
      # Minimal AgentMail REST client for message hydration, attachment downloads, and replies.
      module AgentMailApi
        DEFAULT_BASE_URL = 'https://api.agentmail.to'
        API_REQUEST_TIMEOUT_MS = 15_000
        ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 60_000

        # Structured non-2xx error from the AgentMail API without exposing API keys.
        class ApiError < StandardError
          attr_reader :status_code, :code, :error_name, :fix, :retry_after_seconds

          def initialize(message, **details)
            @status_code = details.fetch(:status_code)
            @code = details[:code]
            @error_name = details[:error_name]
            @fix = details[:fix]
            @retry_after_seconds = details[:retry_after_seconds]
            super(message)
          end
        end

        def message_path(inbox_id, message_id)
          "/v0/inboxes/#{Molecule::HTTP.encode(inbox_id)}/messages/#{Molecule::HTTP.encode(message_id)}"
        end

        def parse_retry_after_seconds(value)
          return unless present?(value)

          trimmed = value.to_s.strip
          return trimmed.to_i if /\A\d+\z/.match?(trimmed)

          at = Time.httpdate(trimmed)
          [(at.to_f - Time.now.to_f).ceil, 0].max
        rescue ArgumentError
          nil
        end

        private

        def api_key
          key = ENV.fetch('AGENTMAIL_API_KEY', nil)
          return key if present?(key)

          Molecule::Secrets.register_package('@molecule/api-emails-inbound-agentmail')
          raise Molecule::Secrets.config_not_configured_error('AGENTMAIL_API_KEY', 'inbound email')
        end

        def base_url
          raw = ENV.fetch('AGENTMAIL_BASE_URL', nil)&.strip
          (present?(raw) ? raw : DEFAULT_BASE_URL).sub(%r{/+\z}, '')
        end

        def agentmail_request(method, path, body = nil)
          headers = { 'Authorization' => "Bearer #{api_key}", 'Accept' => 'application/json' }
          headers['Content-Type'] = 'application/json' unless body.nil?
          response = dispatch_api_call(method, "#{base_url}#{path}", headers, body)
          JSON.parse(response[:data].to_s)
        rescue Molecule::HTTP::Error => e
          raise unless e.response

          raise build_api_error(e.response, method, path), cause: nil
        end

        def dispatch_api_call(method, url, headers, body)
          opts = { headers:, timeout: API_REQUEST_TIMEOUT_MS, responseType: 'text' }
          return Molecule::HTTP.post(url, body, **opts) if method == 'POST'

          Molecule::HTTP.get(url, **opts)
        end

        def build_api_error(response, method, path)
          envelope = parse_error_envelope(response[:data].to_s)
          details = error_details(envelope, response)
          msg = format_api_error(method, path, envelope, response)
          ApiError.new(msg, status_code: response[:status], **details)
        end

        def parse_error_envelope(text)
          parsed = JSON.parse(text)
          parsed.is_a?(Hash) ? parsed : {}
        rescue JSON::ParserError
          {}
        end

        def error_details(envelope, response)
          retry_header = header_value(response[:headers] || {}, 'retry-after')
          { code: string_or_nil(envelope['code']), error_name: string_or_nil(envelope['name']),
            fix: string_or_nil(envelope['fix']), retry_after_seconds: parse_retry_after_seconds(retry_header) }
        end

        def format_api_error(method, path, envelope, response)
          code = string_or_nil(envelope['code'])
          fix = string_or_nil(envelope['fix'])
          detail = error_detail(envelope, response[:data].to_s, response[:statusText])
          parts = ["AgentMail #{method} #{path} failed with HTTP #{response[:status]}"]
          parts << " (#{code})" if code
          parts << ": #{detail}"
          parts << " #{fix}" if fix
          parts.join
        end

        def error_detail(envelope, text, status_text)
          return envelope['message'] if envelope['message'].is_a?(String) && !envelope['message'].empty?

          snippet = text.strip[0, 200]
          return snippet unless snippet.empty?

          present?(status_text) ? status_text.to_s : 'no response body'
        end

        def download_attachment(inbox_id, message_id, attachment_id)
          path = "#{message_path(inbox_id, message_id)}/attachments/#{Molecule::HTTP.encode(attachment_id)}"
          meta = agentmail_request('GET', path)
          url = field(meta, :download_url)
          unless url.is_a?(String) && !url.empty?
            raise "AgentMail returned no download_url for attachment #{attachment_id} of message #{message_id}."
          end

          { meta:, content: fetch_presigned_bytes(url, attachment_id) }
        end

        def fetch_presigned_bytes(url, attachment_id)
          response = Molecule::HTTP.get(url, timeout: ATTACHMENT_DOWNLOAD_TIMEOUT_MS, responseType: 'text')
          response[:data].to_s.b
        rescue Molecule::HTTP::Error => e
          raise unless e.response

          retry_after = parse_retry_after_seconds(header_value(e.response[:headers] || {}, 'retry-after'))
          msg = "AgentMail attachment download for #{attachment_id} failed with HTTP #{e.response[:status]}."
          raise ApiError.new(msg, status_code: e.response[:status], retry_after_seconds: retry_after), cause: nil
        end

        def string_or_nil(value)
          value if value.is_a?(String)
        end
      end
    end
  end
end
