# frozen_string_literal: true

require_relative 'bond'

module Molecule
  # The Web Push singleton and platform-specific transports share a bond type.
  module PushNotifications
    TYPE = 'push-notifications'
    NO_WEB = 'No push notification provider bonded. Call setProvider() with a PushNotificationProvider ' \
             'implementation (e.g. @molecule/api-push-notifications-web-push).'
    INVALID_WEB = 'Invalid Web Push subscription: expected { endpoint, keys: { p256dh, auth } }.'

    class << self
      def provider = Bond.get(TYPE)
      def provider? = Bond.bonded?(TYPE)
      def require_provider = provider || raise(Bond::ConfigurationError, NO_WEB)

      def provider=(instance)
        Bond.bond(TYPE, instance)
      end

      def set_native_provider(platform, instance) = Bond.bond(TYPE, platform, instance)
      def native_provider(platform) = Bond.get(TYPE, platform)
      def native_provider?(platform) = Bond.bonded?(TYPE, platform)

      def require_native_provider(platform)
        native_provider(platform) || raise(Bond::ConfigurationError,
                                           "No native push notification provider bonded for platform '#{platform}'. " \
                                           "Call setNativeProvider('#{platform}', provider) " \
                                           '(e.g. @molecule/api-push-notifications-fcm).')
      end

      def configure(config = nil) = require_provider.configure(config)
      def send(subscription, payload, options = nil) = require_provider.send(subscription, payload, options)
      def send_many(items, payload, options = nil) = require_provider.send_many(items, payload, options)
      def generate_vapid_keys = require_provider.generate_vapid_keys
      def public_key = require_provider.public_key

      def fetch_public_key
        current = require_provider
        current.respond_to?(:fetch_public_key) ? current.fetch_public_key : current.public_key
      end

      def extract_native_token(subscription)
        fields = subscription.is_a?(Hash) ? subscription.values_at(:registrationId, :token) : [subscription]
        fields.grep(String).map(&:strip).find { |item| !item.empty? }
      end

      def resolve_device_platform(target)
        explicit = target[:pushPlatform].to_s.downcase
        return explicit if %w[web fcm apn].include?(explicit)

        sub = target[:pushSubscription]
        return 'web' unless sub.is_a?(Hash) && !web_subscription?(sub)
        return 'fcm' if sub[:registrationType].to_s.upcase == 'FCM'

        sub[:registrationId].is_a?(String) ? 'apn' : 'web'
      end

      def send_to_device(target, payload, options = nil)
        platform = resolve_device_platform(target)
        sub = target[:pushSubscription]
        if platform == 'web'
          raise ArgumentError, INVALID_WEB unless web_subscription?(sub)

          return send(sub, payload, options)
        end
        token = extract_native_token(sub)
        raise ArgumentError, invalid_subscription(platform) unless token

        require_native_provider(platform).send(token, payload, options)
      end

      def send_to_devices(targets, payload, options = nil)
        targets.map do |target|
          platform = resolve_device_platform(target)
          { target:, platform:, result: send_to_device(target, payload, options) }
        rescue StandardError => e
          { target:, platform:, error: e }
        end
      end

      private

      def invalid_subscription(platform)
        "Invalid #{platform.upcase} push subscription: expected a non-empty registrationId or token string."
      end

      def web_subscription?(sub)
        return false unless sub.is_a?(Hash) && sub[:endpoint].is_a?(String) && !sub[:endpoint].empty?

        keys = sub[:keys]
        keys.is_a?(Hash) && keys[:p256dh].is_a?(String) && keys[:auth].is_a?(String)
      end
    end
  end
end
