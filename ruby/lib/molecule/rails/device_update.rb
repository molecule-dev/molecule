# frozen_string_literal: true

module Molecule
  # Apply the same ordered FCM, APN and web subscription union as the API schema.
  class DeviceUpdate
    FIELDS = { name: :name, pushPlatform: :push_platform, hasPushSubscription: :has_push_subscription,
               pushSubscription: :push_subscription }.freeze

    def initialize(body)
      raise ArgumentError unless body.is_a?(Hash) && !body.key?('_json')

      @props = body.symbolize_keys.slice(*FIELDS.keys)
      validate
      @props[:pushSubscription] = subscription(@props[:pushSubscription]) if @props[:pushSubscription]
    end

    attr_reader :props

    def attributes
      props.transform_keys(FIELDS)
    end

    private

    def validate
      raise ArgumentError if props.key?(:name) && !props[:name].is_a?(String)
      raise ArgumentError if props.key?(:pushPlatform) && !%w[web fcm apn].include?(props[:pushPlatform])

      validate_push
    end

    def validate_push
      raise ArgumentError if props.key?(:hasPushSubscription) && ![true, false].include?(props[:hasPushSubscription])
      raise ArgumentError if props[:pushSubscription] == false
    end

    def subscription(input)
      raise ArgumentError unless input.is_a?(Hash)

      return web(input) unless input['registrationId'].is_a?(String)

      attrs = input.slice('registrationId')
      attrs['registrationType'] = 'FCM' if input['registrationType'] == 'FCM'
      attrs
    end

    def web(input)
      raise ArgumentError if input.key?('endpoint') && !input['endpoint'].is_a?(String)

      result = input.slice('endpoint')
      return result unless input.key?('keys')

      keys = input['keys']
      raise ArgumentError unless keys.is_a?(Hash) && %w[p256dh auth].all? { |key| keys[key].is_a?(String) }

      result.merge('keys' => keys.slice('p256dh', 'auth'))
    end
  end
end
