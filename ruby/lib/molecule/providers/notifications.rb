# frozen_string_literal: true

require_relative 'event_http'

module Molecule
  module Providers
    # Both webhook channels use the same success and failure result format.
    class NotificationTransport
      include EventHTTP

      def initialize(url, timeout_ms)
        @url = url
        @timeout = timeout_ms / 1000.0
      end

      def deliver(notification)
        return { success: false, error: "#{label} URL not configured." } if @url.to_s.empty?

        body = JSON.generate(payload(notification))
        response = post(@url, body, headers(body), timeout: @timeout)
        return { success: true } if response.is_a?(Net::HTTPSuccess)

        { success: false, error: "#{name.capitalize} returned HTTP #{response.code}" }
      rescue StandardError => e
        { success: false, error: e.message }
      end
    end

    # Slack incoming webhooks accept only the formatted notification text.
    class SlackNotifications < NotificationTransport
      def initialize(webhook_url: ENV.fetch('NOTIFICATIONS_SLACK_WEBHOOK_URL', nil), timeout_ms: 10_000)
        super(webhook_url, timeout_ms)
      end

      def name = 'slack'

      private

      def label = 'Slack webhook'
      def headers(_body) = {}
      def payload(item) = { text: "*#{item.fetch(:subject)}*\n#{item.fetch(:body)}" }
    end

    # Sign the serialized notification body, including its millisecond UTC timestamp.
    class WebhookNotifications < NotificationTransport
      def initialize(url: ENV.fetch('NOTIFICATIONS_WEBHOOK_URL', nil),
                     secret: ENV.fetch('NOTIFICATIONS_WEBHOOK_SECRET', nil), timeout_ms: 10_000)
        super(url, timeout_ms)
        @secret = secret
      end

      def name = 'webhook'

      private

      def label = 'Webhook'

      def headers(body)
        return {} if @secret.to_s.empty?

        { 'X-Signature-256' => "sha256=#{OpenSSL::HMAC.hexdigest('SHA256', @secret, body)}" }
      end

      def payload(item)
        value = { subject: item.fetch(:subject), body: item.fetch(:body), timestamp: Time.now.utc.iso8601(3) }
        value[:metadata] = item[:metadata] if item.key?(:metadata)
        value
      end
    end
  end
end
