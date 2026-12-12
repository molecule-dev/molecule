# frozen_string_literal: true

require_relative 'service'

module Molecule
  module Providers
    module Hosted
      # The browser push service may refuse delivery even when the broker succeeded.
      class PushServiceError < StandardError
        attr_reader :status_code, :headers, :body

        def initialize(result)
          @status_code, @headers, @body = result.values_at(:statusCode, :headers, :body)
          suffix = [404, 410].include?(@status_code) ? ': the subscription is gone; delete it.' : '.'
          super("The push service answered #{@status_code}#{suffix}")
        end
      end

      # Hosted VAPID identity and per-subscription delivery receipts.
      class Push < Service
        KIND = 'push'
        SCOPE = 'push-notifications'
        LIMIT = 'The serialized payload is too large (the limit is 3072 characters of JSON).'
        SELF_HOSTED = 'generateVapidKeys() is a self-hosted concern: the hosted service signs sends with ' \
                      "molecule.dev's VAPID identity. Use @molecule/api-push-notifications-web-push " \
                      'to serve your own keys.'
        ENDPOINT = 'The subscription needs an "endpoint" URL string (from pushManager.subscribe()).'
        KEY_ERROR = 'The subscription needs "keys.p256dh" and "keys.auth" (the base64url values ' \
                    'pushManager.subscribe() returned).'

        def initialize(**config)
          super
          @key_lock = Mutex.new
        end

        def configure(_config = nil) = nil
        attr_reader :public_key

        def generate_vapid_keys = invalid(SELF_HOSTED)

        def fetch_public_key
          @key_lock.synchronize do
            return @public_key if @public_key

            @public_key = request('push/vapid-key').fetch(:publicKey)
          end
        end

        def send(subscription, payload, options = nil)
          validate_subscription(subscription)
          validate_payload(payload)
          body = { subscription:, payload: }
          body[:options] = options if options
          result = request('push/send', **body)
          raise PushServiceError, result unless result[:statusCode].between?(200, 299)

          result
        end

        def send_many(items, payload, options = nil)
          Array(items).map do |subscription|
            { subscription:, result: send(subscription, payload, options) }
          rescue StandardError => e
            { subscription:, error: e }
          end
        end

        private

        def length(value) = value.encode('UTF-16LE').bytesize / 2
        def present?(value) = value.is_a?(String) && !value.empty?

        def invalid(message)
          raise ServiceError.new(message, 400, 'hostedServices.error.invalidInput')
        end

        def oversized(message)
          raise ServiceError.new(message, 413, 'hostedServices.error.inputTooLarge')
        end

        def validate_subscription(subscription)
          invalid(ENDPOINT) unless subscription.is_a?(Hash) && present?(subscription[:endpoint])
          size = length(subscription[:endpoint])
          oversized("The subscription endpoint is #{size} characters; the limit is 2048.") if size > 2048
          validate_keys(subscription[:keys])
        end

        def validate_keys(keys)
          invalid(KEY_ERROR) unless keys.is_a?(Hash) && %i[auth p256dh].all? { |key| present?(keys[key]) }
          return if %i[auth p256dh].all? { |key| length(keys[key]) <= 512 }

          oversized('The subscription keys are too long; the limit is 512 characters each.')
        end

        def validate_payload(payload)
          unless payload.is_a?(Hash) && present?(payload[:title])
            invalid('The payload needs a non-empty "title" string.')
          end

          size = length(JSON.generate(payload))
          return if size <= 3072

          oversized("The payload is #{size} characters serialized; the limit is 3072 (the Web Push protocol caps " \
                    'the encrypted payload at 4096 bytes).')
        end
      end
    end
  end
end
