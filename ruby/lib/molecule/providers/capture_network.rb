# frozen_string_literal: true

require_relative 'capture'

module Molecule
  module Providers
    # Intercept-only webhook calls never connect to the registration URL.
    class WebhookCapture < DeliveryCapture
      def register(url, events, options = nil)
        return @real.register(url, events, options) if @real

        { id: "captured-#{SecureRandom.uuid}", url:, events:, secret: options&.fetch(:secret, nil) || '',
          active: true, createdAt: Time.now.utc.iso8601(3) }
      end

      def unregister(id) = @real&.unregister(id)
      def list = @real ? @real.list : []
      def get_delivery_log(id, options = nil) = @real ? @real.get_delivery_log(id, options) : []

      def dispatch(event, payload)
        capture('webhook', event, "Webhook dispatch: #{event}", { event:, payload: }) do |id|
          @real ? @real.dispatch(event, payload) : [result(id, "captured-#{SecureRandom.uuid}")]
        end
      end

      def retry(delivery_id)
        @real ? @real.retry(delivery_id) : result(SecureRandom.uuid, delivery_id)
      end

      private

      def result(id, delivery_id)
        { webhookId: "captured-#{id}", deliveryId: delivery_id, status: 200, success: true, duration: 0 }
      end
    end

    # VAPID key generation is intentionally restricted to wrapped transports.
    class PushCapture < DeliveryCapture
      NO_KEYS = 'api-push-capture (intercept-only mode) cannot generate VAPID keys — there is no ' \
                'real push transport behind it. Wrap a real provider instead ' \
                '(createPushCaptureProvider(realProvider)), or generate keys once with ' \
                "web-push's generateVapidKeys() and set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY."

      def configure(config = nil) = @real&.configure(config)
      def public_key = @real&.public_key || ENV.fetch('VAPID_PUBLIC_KEY', nil)
      def fetch_public_key = @real.respond_to?(:fetch_public_key) ? @real.fetch_public_key : public_key

      def generate_vapid_keys
        raise NO_KEYS unless @real

        @real.generate_vapid_keys
      end

      def send(subscription, payload, options = nil)
        capture('push', subscription[:endpoint], payload[:title], { subscription:, payload:, options: }.compact) do
          @real ? @real.send(subscription, payload, options) : { statusCode: 201, headers: {}, body: '' }
        end
      end

      def send_many(subscriptions, payload, options = nil)
        subscriptions.map do |subscription|
          { subscription:, result: send(subscription, payload, options) }
        rescue StandardError => e
          { subscription:, error: e }
        end
      end
    end
  end

  # Capture only categories already installed by the application.
  module ActivityCapture
    ADAPTERS = { email: Providers::Capture, sms: Providers::SmsCapture,
                 'push-notifications': Providers::PushCapture, webhook: Providers::WebhookCapture,
                 channel: Providers::ChannelCapture }.freeze

    def self.setup
      return if ENV['MOLECULE_ACTIVITY_URL'].to_s.empty?

      Activity.sink = Providers::HttpActivity.new
      tee = ENV['MOLECULE_ACTIVITY_MODE'] == 'tee'
      ADAPTERS.each do |category, adapter|
        transport = Bond.get(category)
        Bond.bond(category, adapter.new(tee ? transport : nil)) if transport
      end
    end
  end
end
