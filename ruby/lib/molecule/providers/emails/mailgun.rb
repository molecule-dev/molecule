# frozen_string_literal: true

require 'mail'
require 'stringio'
require 'securerandom'
require_relative 'envelope'

module Molecule
  module Providers
    # Deliver multipart attachments without resolving filenames as local paths.
    class Mailgun
      include EmailEnvelope

      NAME = 'Mailgun'

      def initialize(http: HTTP.new)
        @http = http
      end

      def send_mail(**message)
        payload = prepare(message)
        response = deliver(payload)
        result(response, message)
      rescue HTTP::ResponseError => e
        raise unless test_mode? && e.status == 403 && e.sandbox?

        sandbox_receipt(message)
      end

      def prepare(message)
        fields = { subject: one_line(message[:subject], 'subjects'), **message.slice(:text, :html) }
        fields.merge!(recipients_by_type(message))
        files = message[:attachments]
        fields[:attachments] = files.map { |f| f.slice(:filename, :content, :contentType, :encoding, :cid) } if files
        fields['o:testmode'] = 'yes' if test_mode?
        fields
      rescue StandardError
        failure('prepare', 'EmailMessageError')
        raise
      end

      private

      def result(response, message)
        { accepted: response[:accepted] || recipients(message), rejected: response[:rejected] || [],
          messageId: response[:messageId] || response[:id],
          response: response[:response] || response[:message] }.compact
      end

      def recipients(message)
        message.values_at(:to, :cc, :bcc).compact.flat_map { |field| accepted(field) }
      end

      def test_mode?
        ENV['MAILGUN_TEST_MODE'] == 'true' || /\Asandbox.*\.mailgun\.org\z/i.match?(ENV.fetch('MAILGUN_DOMAIN', nil))
      end

      def sandbox_receipt(message)
        warn 'Mailgun rejected a sandbox recipient. This test-mode receipt does not indicate delivery.'
        stamp = (Time.now.to_r * 1000).floor
        id = "<sandbox-#{stamp}-#{SecureRandom.hex(4)}@#{ENV.fetch('MAILGUN_DOMAIN')}>"
        { accepted: recipients(message), rejected: [], messageId: id, response: 'sandbox-test-mode' }
      end

      def recipients_by_type(message)
        message.slice(:to, :from, :cc, :bcc, :replyTo).compact.transform_values { |v| format_address(v) }
      end

      def format_address(item)
        return item.map { |entry| format_address(entry) } if item.is_a?(Array)
        return one_line(item, 'addresses') if item.is_a?(String)
        raise TypeError, 'Missing email address' unless item.key?(:address)

        mailbox(item)
      end

      def mailbox(item)
        email = Mail::Address.new(one_line(item[:address], 'addresses'))
        name = one_line(item[:name], 'addresses')
        return email.address unless present(name)
        return "#{encoded_name(name)} <#{email.address}>" unless name.ascii_only?

        email.display_name = name
        email.format
      end

      def encoded_name(name)
        word = name.b.gsub(%r{[^a-zA-Z0-9!*+/-]}n) { |b| format('=%02X', b.ord) }.gsub('=20', '_')
        "=?UTF-8?Q?#{word}?="
      end

      def endpoint
        domain = required('MAILGUN_DOMAIN')
        host = present(ENV.fetch('MAILGUN_API_HOST', nil)) || 'api.mailgun.net'
        host = "https://#{host}" unless host.include?('://')
        raise TypeError, 'MAILGUN_API_HOST must be an HTTP or HTTPS endpoint' unless URI(host).is_a?(URI::HTTP)

        "#{host.delete_suffix('/')}/v3/#{URI.encode_uri_component(domain)}/messages"
      end

      def deliver(payload)
        auth = Base64.strict_encode64("api:#{required('MAILGUN_API_KEY')}")
        headers = { 'Authorization' => "Basic #{auth}" }
        response = @http.call(:post, endpoint, headers:, form: form(payload), timeout: delivery_timeout)
        JSON.parse(response.body, symbolize_names: true)
      rescue StandardError => e
        failure('send', e.is_a?(HTTP::ResponseError) && e.status ? "MailgunHttp#{e.status}" : 'MailgunError')
        raise
      end

      def delivery_timeout
        timeout = ENV['MAILGUN_TIMEOUT_MS'].to_f
        timeout = 10_000 unless timeout.positive? && timeout.finite?
        timeout / 1000
      end

      def form(payload)
        data = payload.except(:attachments).transform_keys(replyTo: 'h:Reply-To')
        fields = data.transform_values { |v| v.is_a?(Array) ? v.join(', ') : v }
        return fields if payload[:attachments].to_a.empty?

        fields.to_a + payload[:attachments].map { |file| file_part(file) }
      end

      def file_part(file)
        filename = one_line(file.fetch(:filename), 'attachment names')
        type = one_line(file[:contentType], 'attachment types') || 'application/octet-stream'
        io = StringIO.new(Base64.strict_decode64(encoded(file)))
        [file[:cid] ? 'inline' : 'attachment', io, { filename:, content_type: type }]
      end
    end
  end
end
