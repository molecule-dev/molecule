# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module Sms
      # Twilio Messages REST API with scheduled delivery and status polling.
      class Twilio < Base
        NAME = 'Twilio'
        PREFIX = 'TWILIO'

        def get_status(id)
          credentials
          result = request(:get, "/#{URI.encode_uri_component(id)}.json")
          status = normalize(result['status'])
          delivered = result['date_updated'] if status == 'delivered'
          error = result['error_message']
          { id: result['sid'], status:, deliveredAt: delivered && Time.parse(delivered).utc.iso8601(3),
            error: error.to_s.empty? ? nil : error }.compact
        end

        private

        def credentials
          @credentials ||= [credential(:account_sid, 'accountSid'), credential(:auth_token, 'authToken')]
        end

        def deliver(to, message, from, options)
          fields = { To: to, From: from, Body: message }
          at = options[:scheduled_at] || options[:scheduledAt]
          fields.merge!(SendAt: at.getutc.iso8601(3), ScheduleType: 'fixed') if at
          callback = options[:callback_url] || options[:callbackUrl]
          fields[:StatusCallback] = callback unless callback.to_s.empty?
          result = request(:post, '.json', fields)
          { id: result['sid'], status: normalize(result['status']), to: result['to'] }
        end

        def request(method, suffix, fields = nil)
          sid = URI.encode_uri_component(@credentials.first)
          url = "https://api.twilio.com/2010-04-01/Accounts/#{sid}/Messages#{suffix}"
          headers = { 'Authorization' => "Basic #{Base64.strict_encode64(@credentials.join(':'))}" }
          JSON.parse(@http.call(method, url, headers:, form: fields).body)
        end

        def normalize(status)
          case status
          when 'sent', 'sending' then 'sent'
          when 'delivered', 'read' then 'delivered'
          when 'failed', 'undelivered', 'canceled' then 'failed'
          else 'queued'
          end
        end
      end
    end
  end
end
