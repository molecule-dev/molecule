# frozen_string_literal: true

require 'json'
require_relative 'queue/memory'
require_relative 'queue/rabbit'
require 'securerandom'

module Molecule
  module Providers
    # Adapters share a stable message identifier and attribute envelope.
    class MessageQueue
      def send_message(queue, body:, attributes: {}, id: SecureRandom.uuid)
        publish(queue, JSON.generate(id:, body:, attributes:, __molecule_queue_envelope: 1))
        id
      end

      def receive(queue)
        raw = pop(queue)
        JSON.parse(raw) if raw
      end
    end

    # A dedicated FIFO namespace avoids mixing native jobs with BullMQ internals.
    class RedisQueue < MessageQueue
      def initialize(url: ENV.fetch('REDIS_URL'))
        require 'redis'
        super()
        @client = Redis.new(url:)
      end

      def publish(queue, data) = @client.rpush("molecule:ruby:queue:#{queue}", data)
      def pop(queue) = @client.lpop("molecule:ruby:queue:#{queue}")
      def close = @client.close
    end
  end
end
