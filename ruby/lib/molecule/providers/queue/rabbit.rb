# frozen_string_literal: true

require 'uri'
require_relative 'delivery'

module Molecule
  module Providers
    # RabbitMQ delivery tags are only valid on the channel receiving the delivery.
    class RabbitReceipt
      def initialize(channel, info)
        @channel = channel
        @info = info
        @lock = Mutex.new
      end

      def call(action)
        @lock.synchronize do
          return if @settled

          @settled = true
          return @channel.ack(@info.delivery_tag) if action == :ack

          @channel.nack(@info.delivery_tag, false, action == :nack || !@info.redelivered)
        end
      end

      def delivery(properties, content)
        tag = @info.delivery_tag.to_s
        headers = properties.headers || {}
        count = headers.dig('x-death', 0, 'count') || 1
        timestamp = Time.at(properties.timestamp) if properties.timestamp
        Delivery.new(properties.message_id || tag, decode(content), headers, count, tag, timestamp, self)
      end

      private

      def decode(content)
        JSON.parse(content)
      rescue JSON::ParserError
        content
      end
    end

    # Wire-compatible AMQP JSON body with message ID and attributes on the AMQP properties.
    class RabbitChannel
      attr_reader :name

      def initialize(channel, name, arguments)
        @name = name
        @channel = channel
        @queue = channel.queue(name, durable: true, arguments:)
      end

      def send_message(body:, id: nil, attributes: nil, delay_seconds: 0, **)
        msg_id = id || SecureRandom.uuid
        target = delay_seconds.positive? ? delay_queue((delay_seconds * 1000).round) : @queue
        target.publish(JSON.generate(body), persistent: true, message_id: msg_id, headers: attributes || {})
        msg_id
      end

      def send_batch(messages) = messages.map { |message| send_message(**message) }

      def receive(max_messages: 10, **)
        batch = []
        max_messages.times do
          info, properties, content = @queue.pop(manual_ack: true)
          break unless info

          batch << RabbitReceipt.new(@channel, info).delivery(properties, content)
        end
        batch
      end

      def subscribe(max_messages: nil, **, &handler)
        @channel.prefetch(max_messages) if max_messages
        consumer = @queue.subscribe(manual_ack: true) do |info, properties, content|
          receipt = RabbitReceipt.new(@channel, info)
          handler.call(receipt.delivery(properties, content))
          receipt.call(:ack)
        rescue StandardError => e
          Bond.get(:logger)&.error("RabbitMQ subscriber failed: #{e.message}")
          receipt.call(:failed)
        end
        -> { consumer.cancel }
      end

      def size = @queue.message_count
      def purge = @queue.purge
      def delete = @queue.delete

      private

      def delay_queue(milliseconds)
        args = { 'x-message-ttl' => milliseconds, 'x-dead-letter-exchange' => '', 'x-dead-letter-routing-key' => name }
        @channel.queue("#{name}.delay.#{milliseconds}", durable: true, arguments: args)
      end
    end

    # Bunny restores channels and subscriptions during automatic connection recovery.
    class RabbitQueue
      def initialize(url: ENV.fetch('RABBITMQ_URL', nil), prefetch: nil, **options)
        require 'bunny'
        @connection = connect(url, options).start
        @channel = @connection.create_channel
        @channel.prefetch(prefetch) if prefetch
        @queues = {}
        @mutex = Mutex.new
      end

      def queue(name, **options)
        @mutex.synchronize do
          return @queues[name] if @queues.key?(name) && options.empty?

          @queues[name] = RabbitChannel.new(@channel, name, arguments(options))
        end
      end
      alias create_queue queue

      def delete_queue(name)
        queue(name).delete
        @mutex.synchronize { @queues.delete(name) }
      end

      def list_queues = @mutex.synchronize { @queues.keys }
      def close = @connection.close
      def ping = @channel.queue('molecule:readiness-probe', durable: false, auto_delete: true)
      def send_message(name, **message) = queue(name).send_message(**message)

      def receive(name)
        delivery = queue(name).receive(max_messages: 1).first
        return unless delivery

        delivery.ack
        { 'id' => delivery.id, 'body' => delivery.body, 'attributes' => delivery.attributes }
      end

      private

      def connect(url, options)
        return Bunny.new(**connection_options, **options) unless url

        uri = URI(url)
        uri.path = '/%2F' if ['', '/'].include?(uri.path)
        Bunny.new(uri.to_s)
      end

      def connection_options
        { host: ENV.fetch('RABBITMQ_HOST', 'localhost'), port: ENV.fetch('RABBITMQ_PORT', '5672').to_i,
          username: ENV.fetch('RABBITMQ_USER', 'guest'), password: ENV.fetch('RABBITMQ_PASSWORD', 'guest'),
          vhost: ENV.fetch('RABBITMQ_VHOST', '/') }
      end

      def arguments(options)
        args = {}
        ttl = options[:message_retention_seconds]
        args['x-message-ttl'] = ttl * 1000 if ttl
        args['x-max-length-bytes'] = options[:max_message_size] if options[:max_message_size]
        if options[:dead_letter_queue]
          args['x-dead-letter-exchange'] = ''
          args['x-dead-letter-routing-key'] = options.dig(:dead_letter_queue, :name)
        end
        args
      end
    end
  end
end
