# frozen_string_literal: true

require 'json'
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

    # Process-local FIFO for development.
    class MemoryQueue < MessageQueue
      def initialize
        super
        @queues = {}
        @mutex = Mutex.new
      end

      def publish(queue, data)
        @mutex.synchronize { (@queues[queue] ||= []) << data }
      end

      def pop(queue)
        @mutex.synchronize { @queues[queue]&.shift }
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

    # Persistent messages in durable named AMQP queues.
    class RabbitQueue < MessageQueue
      def initialize(url: ENV.fetch('RABBITMQ_URL'))
        require 'bunny'
        super()
        uri = URI(url)
        uri.path = '/%2F' if ['', '/'].include?(uri.path)
        @connection = Bunny.new(uri.to_s).start
        @channel = @connection.create_channel
      end

      def publish(queue, data) = @channel.queue(queue, durable: true).publish(data, persistent: true)
      def pop(queue) = @channel.queue(queue, durable: true).pop.last
      def close = @connection.close
    end
  end
end
