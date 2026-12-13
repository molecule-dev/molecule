# frozen_string_literal: true

require 'securerandom'

module Molecule
  module Testing
    # In-memory mock logger capturing entries by severity level.
    class MockLogger
      attr_reader :logs

      def initialize
        @logs = []
      end

      def reset
        @logs.clear
      end

      def get_logs_by_level(level)
        str = level.to_s
        @logs.select { |entry| entry[:level] == str }
      end

      def trace(message, *args) = record('trace', message, args)
      def debug(message, *args) = record('debug', message, args)
      def info(message, *args) = record('info', message, args)
      def warn(message, *args) = record('warn', message, args)
      def error(message, *args) = record('error', message, args)

      def level=(_level)
        nil
      end

      def level
        'trace'
      end

      private

      def record(level, message, args)
        @logs << { level:, message:, args:, timestamp: Time.now.utc }
        nil
      end
    end

    # Single in-memory mock queue with messages, subscribers, and ack/nack.
    class MockQueueInstance
      attr_reader :name, :messages

      def initialize(name)
        @name = name
        @messages = []
        @subscribers = {}
      end

      def send(message)
        id = message[:id] || message['id'] || SecureRandom.uuid
        body = message.key?(:body) ? message[:body] : message['body']
        @messages << { id:, body: }
        notify_subscribers(id, body)
        id
      end

      def send_batch(msgs)
        msgs.map { |msg| send(msg) }
      end

      def receive(options = nil)
        max = (options.is_a?(Hash) ? (options[:maxMessages] || options['maxMessages']) : nil) || 10
        @messages.first(max).map { |msg| build_received(msg[:id], msg[:body]) }
      end

      def subscribe(handler = nil, _options = nil, &block)
        callback = block || handler
        id = SecureRandom.uuid
        @subscribers[id] = callback
        -> { @subscribers.delete(id) }
      end

      def size
        @messages.length
      end

      def purge
        @messages.clear
        nil
      end

      private

      def notify_subscribers(id, body)
        received = build_received(id, body)
        @subscribers.each_value { |handler| handler.call(received) }
      end

      def build_received(id, body)
        {
          id:, body:, receiptHandle: id,
          ack: -> { remove_message(id) },
          nack: -> {}
        }
      end

      def remove_message(id)
        idx = @messages.index { |msg| msg[:id] == id }
        @messages.delete_at(idx) if idx
        nil
      end
    end

    # In-memory mock QueueProvider lazily creating named MockQueueInstances.
    class MockQueue
      attr_reader :queues

      def initialize
        @queues = {}
      end

      def reset
        @queues.clear
      end

      def queue(name)
        @queues[name] ||= MockQueueInstance.new(name)
      end

      def list_queues
        @queues.keys
      end

      def create_queue(name)
        queue(name)
      end

      def delete_queue(name)
        @queues.delete(name)
        nil
      end

      def close
        nil
      end
    end
  end
end
