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

      def send_mail(from:, to:, subject:, text:, **)
        recipients = Array(to)
        id = deliver(from, recipients, subject, text, **)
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

      def deliver(from, to, subject, text, **)
        id = SecureRandom.uuid
        messages << { id:, from:, to:, subject:, text:, ** }
        id
      end
    end

    # SendGrid v3 mail delivery.
    class SendGrid < Email
      def deliver(from, to, subject, text, **options)
        headers = { 'Authorization' => "Bearer #{ENV.fetch('SENDGRID_API_KEY')}" }
        json = payload(from, to, subject, text, options)
        @http.call(:post, 'https://api.sendgrid.com/v3/mail/send', headers:, json:)['X-Message-Id']
      end

      private

      def payload(from, to, subject, text, options)
        targets = { to:, **options.slice(:cc, :bcc) }.transform_values do |list|
          Array(list).map { |email| { email: } }
        end
        content = [{ type: 'text/plain', value: text }]
        content << { type: 'text/html', value: options[:html] } if options[:html]
        result = { personalizations: [targets], from: { email: from }, subject:, content: }
        result[:reply_to] = { email: options[:replyTo] } if options[:replyTo]
        result
      end
    end

    # Mailgun's messages endpoint accepts a form-encoded envelope.
    class Mailgun < Email
      def deliver(from, to, subject, text, **options)
        auth = Base64.strict_encode64("api:#{ENV.fetch('MAILGUN_API_KEY')}")
        headers = { 'Authorization' => "Basic #{auth}" }
        url = "https://api.mailgun.net/v3/#{URI.encode_www_form_component(ENV.fetch('MAILGUN_DOMAIN'))}/messages"
        form = envelope(from, to, subject, text, options)
        JSON.parse(@http.call(:post, url, headers:, form:).body).fetch('id')
      end

      private

      def envelope(from, to, subject, text, options)
        form = { from:, to: to.join(', '), subject:, text: }
        form.merge!(options.slice(:cc, :bcc).transform_values { |addresses| Array(addresses).join(', ') })
        form[:html] = options[:html] if options[:html]
        form['h:Reply-To'] = options[:replyTo] if options[:replyTo]
        form
      end
    end
  end
end
