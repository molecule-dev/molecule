# frozen_string_literal: true

require 'json'
require 'openssl'
require 'net/http'
require 'timeout'
require 'securerandom'
require_relative '../../public_addresses'

module Molecule
  module Providers
    module Hooks
      # Validate every DNS answer and connect to the validated IP. Do not follow redirects.
      class Transport
        include PublicAddresses

        def call(url, body, headers, timeout)
          uri = URI(url)
          return 0 unless uri.is_a?(URI::HTTP) && !uri.userinfo

          Timeout.timeout(timeout.fdiv(1000)) do
            target = resolve_public_address(uri.hostname)
            return 0 unless target

            request(uri, target[:address], body, headers)
          end
        end

        private

        def request(uri, address, body, headers)
          client = Net::HTTP.new(uri.hostname, uri.port, nil)
          client.ipaddr = address
          client.use_ssl = uri.scheme == 'https'
          client.max_retries = 0
          client.start do |http|
            http.request_post(uri.request_uri, body, headers) { |response| return response.code.to_i }
          end
        end
      end

      # Each webhook keeps its own retry limit, signing key and custom headers.
      class Registration
        attr_reader :id, :events, :retries, :url

        def initialize(url, events, options, retries)
          @url = url
          @events = events.dup
          @retries = options.fetch(:retryCount, retries)
          @headers = options.fetch(:headers, {})
          @secret = options[:secret] || SecureRandom.uuid
          @id = SecureRandom.uuid
          @created = Time.now.utc
        end

        def details
          { id:, url:, events: events.dup, secret: @secret, active: true, createdAt: @created }
        end

        def headers(event, key, signature_header, body)
          digest = OpenSSL::HMAC.hexdigest('SHA256', @secret, body)
          { 'content-type' => 'application/json', 'x-webhook-event' => event,
            'x-webhook-delivery-id' => key, signature_header => digest }.compact.merge(@headers)
        end
      end

      # Delivery data is retained for retries even when the registration is removed.
      class Delivery
        attr_reader :id, :webhook, :event, :payload, :key

        def initialize(webhook, event, payload, key = nil)
          @id = SecureRandom.uuid
          @webhook = webhook
          @event = event
          @payload = payload
          @key = key
          @created = Time.now.utc
        end

        def result(status, duration)
          { webhookId: webhook.id, deliveryId: id, status:, success: (200..299).cover?(status), duration: }
        end

        def record(outcome)
          { id:, deliveryKey: key, webhookId: webhook.id, event:, createdAt: key ? Time.now.utc : @created }
            .compact.merge(payload:, **outcome.slice(:status, :success, :duration))
        end
      end
    end
  end
end
