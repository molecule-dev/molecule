# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module Sms
      # Vonage exposes delivery receipts by callback only.
      class Vonage < Base
        NAME = 'Vonage'
        PREFIX = 'VONAGE'

        def get_status(_id)
          raise 'Vonage SMS API does not support message status polling. ' \
                'Use the callbackUrl option to receive delivery receipts via webhook.'
        end

        private

        def credentials
          @credentials ||= { api_key: credential(:api_key, 'apiKey'), api_secret: credential(:api_secret, 'apiSecret') }
        end

        def deliver(to, message, from, options)
          if options[:scheduled_at] || options[:scheduledAt]
            raise 'Vonage SMS API does not support scheduled sending. Use a job scheduler to delay dispatch.'
          end

          fields = @credentials.merge(to:, from:, text: message)
          callback = options[:callback_url] || options[:callbackUrl]
          fields.merge!(callback:, 'status-report-req': true) unless callback.to_s.empty?
          response = @http.call(:post, 'https://rest.nexmo.com/sms/json', json: fields)
          project(JSON.parse(response.body).fetch('messages').first, to)
        end

        def project(message, to)
          error = message['error-text'] || message['errorText']
          raise "Vonage rejected the SMS to #{to}: #{error}" unless error.to_s.empty?

          { id: message['messageId'] || message['message-id'] || '',
            status: message['status'] == '0' ? 'queued' : 'failed',
            to: message['to'] || to }
        end
      end
    end
  end
end
