# frozen_string_literal: true

require 'base64'
require 'securerandom'
require_relative 'http'
require_relative 'capture'
require_relative 'emails/sendgrid'
require_relative 'emails/ses'
require_relative 'emails/resend'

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
