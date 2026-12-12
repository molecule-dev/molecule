# frozen_string_literal: true

require_relative 'envelope'
require_relative '../../http'

module Molecule
  module Providers
    # Resend transactional messages over HTTPS with redirects disabled.
    class Resend
      include EmailEnvelope

      NAME = 'Resend'
      SAFE = %r{\A[A-Za-z0-9 !#$%&'*+\-/=?^_`{|}~.]*\z}

      # Public response fields from the Resend API, excluding any request metadata.
      class ApiError < StandardError
        attr_reader :status, :code, :body

        def initialize(status, parsed, raw)
          @status = status
          @body = parsed.slice(:message, :name, :statusCode) if parsed.is_a?(Hash)
          @code = @body&.dig(:name)
          detail = @body&.dig(:message) || (raw.strip.empty? ? 'no response body' : raw.strip)
          super("Resend API error #{status}#{code && " (#{code})"}: #{detail}")
        end
      end

      def send_mail(**message)
        operation = 'prepare'
        key = required('RESEND_API_KEY')
        payload = prepare(message)
        operation = 'send'
        validate_headers(payload)
        status, id = deliver(key, payload)
        { accepted: accepted(message[:to]), rejected: [], messageId: id, response: status.to_s }.compact
      rescue StandardError => e
        failure(operation, failure_name(e, operation))
        raise
      end

      private

      def failure_name(error, operation)
        return 'EmailConfigurationOrMessageError' if operation == 'prepare'

        error.is_a?(ApiError) ? "ResendHttp#{error.status}" : 'ResendError'
      end

      def format_address(item)
        return item if item.is_a?(String)

        name = item[:name].to_s.gsub(/[\r\n]+/, ' ').strip
        return item[:address] if name.empty?

        name = name.inspect unless SAFE.match?(name)
        "#{name} <#{item[:address]}>"
      end

      def sender(from)
        return format_address(from) if from && !address(from).strip.empty?

        required('RESEND_FROM').strip
      end

      def prepare(message)
        fields = { from: sender(message[:from]), subject: message[:subject] }
        recipients(fields, message)
        attach(fields, message[:attachments])
        fields.merge(message.slice(:text, :html).select { |_, v| present(v) })
      end

      def recipients(fields, message)
        %i[to cc bcc].each do |key|
          items = message[key]
          fields[key] = list(items).map { |item| format_address(item) } if items && items != []
        end
        fields[:reply_to] = format_address(message[:replyTo]) if message[:replyTo]
      end

      def attach(fields, files)
        fields[:attachments] = files.map { |item| attachment(item) } if files && !files.empty?
      end

      def attachment(item)
        { content: encoded(item), filename: item[:filename], content_type: present(item[:contentType]),
          content_id: present(item[:cid]) }.compact
      end

      def validate_headers(fields)
        fields.values_at(:from, :to, :cc, :bcc, :reply_to, :subject).flatten.each do |value|
          one_line(value, 'addresses and subjects')
        end
      end

      def endpoint
        url = ENV.fetch('RESEND_BASE_URL', 'https://api.resend.com').sub(%r{/+\z}, '')
        raise ArgumentError, 'HTTPS required' unless URI(url).is_a?(URI::HTTPS)

        "#{url}/emails"
      end

      def deliver(key, payload)
        headers = { 'Authorization' => "Bearer #{key}", 'Content-Type' => 'application/json' }
        response = Molecule::HTTP.post(endpoint, payload, headers:, redirect: 'error', responseType: 'text')
        result(response)
      rescue Molecule::HTTP::Error => e
        raise 'Resend request failed', cause: nil unless e.response

        raw = e.response[:data].to_s
        raise ApiError.new(e.response[:status], parse(raw), raw), cause: nil
      end

      def result(response)
        body = parse(response[:data])
        [response[:status], body.is_a?(Hash) && body[:id].is_a?(String) ? body[:id] : nil]
      end

      def parse(raw)
        JSON.parse(raw, symbolize_names: true)
      rescue JSON::ParserError
        nil
      end
    end
  end
end
