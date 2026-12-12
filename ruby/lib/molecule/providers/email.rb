# frozen_string_literal: true

require 'base64'
require 'securerandom'
require_relative 'http'

module Molecule
  module Providers
    # All transports take the same envelope and return accepted recipients.
    class Email
      def initialize(http: HTTP.new)
        @http = http
      end

      def send_mail(from:, to:, subject:, text:)
        recipients = Array(to)
        id = deliver(from, recipients, subject, text)
        { messageId: id, accepted: recipients, rejected: [] }
      end
    end

    # Local delivery preserves the envelope for application tests.
    class Capture < Email
      attr_reader :messages

      def initialize
        super
        @messages = Thread::Queue.new
      end

      def deliver(from, to, subject, text)
        id = SecureRandom.uuid
        messages << { id:, from:, to:, subject:, text: }
        id
      end
    end

    # SendGrid v3 mail delivery.
    class SendGrid < Email
      def deliver(from, to, subject, text)
        headers = { 'Authorization' => "Bearer #{ENV.fetch('SENDGRID_API_KEY')}" }
        json = { personalizations: [{ to: to.map { |email| { email: } } }], from: { email: from },
                 subject:, content: [{ type: 'text/plain', value: text }] }
        @http.call(:post, 'https://api.sendgrid.com/v3/mail/send', headers:, json:)['X-Message-Id']
      end
    end

    # Mailgun's messages endpoint accepts a form-encoded envelope.
    class Mailgun < Email
      def deliver(from, to, subject, text)
        auth = Base64.strict_encode64("api:#{ENV.fetch('MAILGUN_API_KEY')}")
        headers = { 'Authorization' => "Basic #{auth}" }
        url = "https://api.mailgun.net/v3/#{URI.encode_www_form_component(ENV.fetch('MAILGUN_DOMAIN'))}/messages"
        form = { from:, to: to.join(', '), subject:, text: }
        JSON.parse(@http.call(:post, url, headers:, form:).body).fetch('id')
      end
    end
  end
end
