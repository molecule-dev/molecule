# frozen_string_literal: true

require 'securerandom'
require 'time'
require_relative '../activity'
require_relative '../analytics'
require_relative 'event_http'

module Molecule
  module Providers
    # Intercept deliveries locally or record their outcome alongside a real transport.
    class DeliveryCapture
      def initialize(real = nil)
        @real = real
      end

      private

      def capture(type, recipient, summary, payload)
        id = SecureRandom.uuid
        event = { type:, id:, recipient:, summary:, payload: }
        result = yield(id)
        record(event, status(type, result), result)
        result
      rescue StandardError => e
        record(event, 'failed', { error: failure(e) })
        raise
      end

      def status(type, result)
        return 'captured' unless @real

        type == 'sms' && result[:status] == 'failed' ? 'failed' : 'sent'
      end

      def failure(error) = error.message

      def record(event, status, result)
        Activity.record(event.merge(status:, result:, timestamp: Time.now.utc.iso8601(3)))
      rescue StandardError
        nil
      end
    end

    # Delivery failures must never expose transport error text in email activity.
    class Capture < DeliveryCapture
      attr_reader :messages

      def initialize(real = nil)
        super
        @messages = Thread::Queue.new
      end

      def send_mail(**message)
        to = message.fetch(:to)
        accepted = [to].flatten.map { |item| item.is_a?(Hash) ? item.fetch(:address) : item }
        capture('email', accepted.first, message[:subject], message) do |id|
          next @real.send_mail(**message) if @real

          messages << message.merge(id: "captured-#{id}")
          { accepted:, rejected: [], messageId: "captured-#{id}" }
        end
      end

      private

      def failure(_error)
        Molecule::Analytics.track_bond_failure(bond: 'emails-capture', operation: 'send',
                                               error: { name: 'EmailDeliveryError' })
        'Email delivery failed'
      end

      def record(event, status, result)
        Activity.sink&.record(event.merge(status:, result:, timestamp: Time.now.utc.iso8601(3)))
      rescue StandardError
        Molecule::Analytics.track_bond_failure(bond: 'emails-capture', operation: 'record',
                                               error: { name: 'ActivitySinkError' })
      end
    end

    # Bulk delivery retains order and accounts for failures returned or raised.
    class SmsCapture < DeliveryCapture
      def send(to, message, options = nil)
        capture('sms', to, message, { to:, message:, options: }.compact) do |id|
          @real ? @real.send(to, message, options) : { id: "captured-#{id}", status: 'sent', to: }
        end
      end

      def send_bulk(messages)
        results = messages.map do |msg|
          send(msg[:to], msg[:message], msg[:options])
        rescue StandardError
          { id: '', status: 'failed', to: msg[:to] }
        end
        failed = results.count { |item| item[:status] == 'failed' }
        { results:, total: messages.size, successful: messages.size - failed, failed: }
      end

      def get_status(id) = @real ? @real.get_status(id) : { id:, status: 'sent' }
    end

    # Local inbound messages carry no claim of signature verification.
    class ChannelCapture < DeliveryCapture
      FEATURES = { text: true, buttons: true, attachments: true, threads: true, signedWebhooks: false }.freeze

      def name = @real&.name || 'capture'

      def send_message(to, message)
        capture('channel', to, message[:text], { to:, message: }) do |id|
          if @real
            @real.send_message(to, message)
          else
            { messageId: "captured-#{id}", deliveredAt: Time.now.utc.iso8601(3) }
          end
        end
      end

      def verify_webhook_signature(headers, body) = @real&.verify_webhook_signature(headers, body) || false
      def list_supported_features = @real&.list_supported_features || FEATURES

      def parse_inbound(payload)
        @real&.parse_inbound(payload) || { from: '', channel: name, payload:, receivedAt: Time.now.utc.iso8601(3) }
      end
    end
  end
end
