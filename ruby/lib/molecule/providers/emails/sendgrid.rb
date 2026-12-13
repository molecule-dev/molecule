# frozen_string_literal: true

require_relative 'envelope'

module Molecule
  module Providers
    # SendGrid v3 mail delivery, including sandbox mode and inline attachments.
    class SendGrid
      include EmailEnvelope

      NAME = 'SendGrid'

      def initialize(http: HTTP.new)
        @http = http
      end

      def send_mail(**message)
        key = required('SENDGRID_API_KEY')
        headers = { 'Authorization' => "Bearer #{key}" }
        url = ENV.fetch('SENDGRID_BASE_URL', 'https://api.sendgrid.com').delete_suffix('/')
        response = @http.call(:post, "#{url}/v3/mail/send", headers:, json: payload(message))
        { accepted: accepted(message[:to]), rejected: [], messageId: response['X-Message-Id'],
          response: response.code.to_s }.compact
      rescue StandardError => e
        failure('send', error_name(e))
        raise
      end

      private

      def error_name(error)
        error.respond_to?(:status) && error.status ? "SendGridHttp#{error.status}" : 'SendGridError'
      end

      def recipient(item)
        fields = { email: address(item), name: item.is_a?(Hash) ? item[:name] : nil }.compact
        fields.each_value { |value| one_line(value, 'addresses') }
        fields
      end

      def content(message)
        parts = []
        parts << { type: 'text/plain', value: message[:text] } if present(message[:text])
        parts << { type: 'text/html', value: message[:html] } if present(message[:html])
        raise 'SendGrid messages require text or HTML content' if parts.empty?

        parts
      end

      def attachment(item)
        { content: encoded(item), filename: item[:filename], type: item[:contentType],
          disposition: item[:cid] ? 'inline' : 'attachment', contentId: item[:cid] }.compact
      end

      def payload(message)
        subject = one_line(message[:subject], 'subjects')
        parts = content(message)
        targets = message.slice(:to, :cc, :bcc).compact.transform_values { |v| list(v).map { |a| recipient(a) } }
        result = { personalizations: [targets], from: recipient(message[:from]), subject:, content: parts }
        extras(result, message)
      end

      def extras(result, message)
        result[:reply_to] = recipient(message[:replyTo]) if message[:replyTo]
        files = message[:attachments]
        result[:attachments] = files.map { |item| attachment(item) } if files && !files.empty?
        result[:mail_settings] = { sandbox_mode: { enable: true } } if ENV['SENDGRID_TEST_MODE'] == 'true'
        result
      end
    end
  end
end
