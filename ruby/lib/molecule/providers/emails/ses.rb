# frozen_string_literal: true

require_relative 'envelope'
require_relative '../../utilities/mail_message'

module Molecule
  module Providers
    # Submit raw MIME through SESv2. Blind recipients belong only in the envelope.
    class Ses
      include EmailEnvelope

      NAME = 'Ses'

      def initialize(client: nil)
        require 'aws-sdk-sesv2'
        @client = client
      end

      def client
        @client ||= begin
          endpoint = present(ENV.fetch('AWS_SES_ENDPOINT', nil))
          region = present(ENV.fetch('AWS_SES_REGION', nil)) || 'us-east-1'
          Aws::SESV2::Client.new(**{ region:, endpoint: }.compact)
        end
      end

      def send_mail(**message)
        mail, id = deliver(message)
        if id.to_s.empty?
          failure('send', 'SesError')
          raise 'AWS SES email response did not contain a message ID.'
        end

        region = client.config.region
        domain = region == 'us-east-1' ? 'email' : region
        formatted = id.include?('@') ? id : "#{id}@#{domain}.amazonses.com"
        { accepted: mail.recipients, rejected: [], messageId: "<#{formatted}>", response: id }
      end

      private

      def deliver(message)
        data = message.dup
        %i[from to cc bcc replyTo].each { |key| data[key] = addresses(data[key]) if data[key] }
        mail = MailMessage.new(data)
        result = client.send_email(from_email_address: data[:from], destination: { to_addresses: mail.recipients },
                                   content: { raw: { data: mail.encoded } })
        [mail, result.message_id]
      rescue StandardError => e
        raise public_error(e), cause: nil
      end

      def addresses(input)
        return input.map { |value| addresses(value) } if input.is_a?(Array)
        return one_line(input, 'addresses') if input.is_a?(String)

        address = Mail::Address.new(one_line(input.fetch(:address), 'addresses'))
        address.display_name = one_line(input[:name], 'addresses') if input[:name]
        address.format
      end

      def public_error(error)
        status = error.context.http_response.status_code if error.is_a?(Aws::Errors::ServiceError)
        if status && (300..599).cover?(status)
          failure('send', "SesHttp#{status}")
          return RuntimeError.new("AWS SES email request returned HTTP #{status}.")
        end

        failure('send', 'SesError')
        if error.is_a?(Aws::Errors::MissingCredentialsError)
          return Secrets::NotConfigured.new('AWS SES credentials are required for email delivery.')
        end

        RuntimeError.new('AWS SES email request failed.')
      end
    end
  end
end
