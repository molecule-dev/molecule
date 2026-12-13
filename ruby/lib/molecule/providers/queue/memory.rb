# frozen_string_literal: true

require 'monitor'
require_relative 'delivery'
require_relative 'leases'
require_relative 'subscription'

module Molecule
  module Providers
    # A queue uses its provider's reentrant monitor, including transfers to a dead-letter queue.
    class MemoryChannel
      include Leases
      include Subscription

      attr_reader :name

      def initialize(owner, name, monitor, options)
        @owner = owner
        @name = name
        @monitor = monitor
        @changed = monitor.new_cond
        @options = options
        @maximum = options.dig(:dead_letter_queue, :max_receive_count) || options.fetch(:max_receive_count)
        @messages = []
        @dedup = {}
      end

      def send_message(deduplication_id: nil, **message)
        @monitor.synchronize do
          assert_open
          key = deduplication_id if @options[:fifo] && !deduplication_id.to_s.empty?
          @dedup.delete_if { |_, (_, expiry)| expiry <= Time.now } if key
          return @dedup.fetch(key).first if @dedup.key?(key)

          enqueue(key, StoredMessage.new(**message))
        end
      end

      def send_batch(messages) = messages.map { |message| send_message(**message) }
      def size = @monitor.synchronize { @messages.size }

      def purge
        @monitor.synchronize { @messages.clear }
      end

      def receive(max_messages: 10, visibility_timeout: @options.fetch(:visibility_timeout), wait_time_seconds: 0,
                  &stop)
        deadline = Time.now + wait_time_seconds
        @monitor.synchronize do
          loop do
            return [] if @closed || stop&.call

            now = Time.now
            batch = lease(max_messages, visibility_timeout, now)
            return batch unless batch.empty? && now < deadline

            @changed.wait(wake_at(deadline, now) - now)
          end
        end
      end

      def close
        @monitor.synchronize do
          @closed = true
          @messages.clear
          @dedup.clear
          @changed.broadcast
        end
      end

      private

      def assert_open
        raise %(Memory queue "#{name}" is closed) if @closed
      end

      def enqueue(key, message)
        @messages << message
        @dedup[key] = [message.id, Time.now + 300] if key
        @changed.broadcast
        message.id
      end
    end

    # In-process provider with optional FIFO grouping and five-minute deduplication.
    class MemoryQueue
      DEFAULTS = { visibility_timeout: 30, max_receive_count: 3, redelivery_delay_seconds: 0,
                   handler_failure_redelivery_delay_seconds: 1 }.freeze

      def initialize(**options)
        @monitor = Monitor.new
        @queues = {}
        @options = DEFAULTS.merge(options)
      end

      def queue(name, **options)
        @monitor.synchronize do
          @queues[name] ||= MemoryChannel.new(self, name, @monitor, @options.merge(options))
        end
      end
      alias create_queue queue

      def list_queues = @monitor.synchronize { @queues.keys }
      def delete_queue(name) = @monitor.synchronize { @queues.delete(name)&.close }
      def send_message(name, **message) = queue(name).send_message(**message)

      def receive(name)
        delivery = queue(name).receive(max_messages: 1).first
        return unless delivery

        delivery.ack
        { 'id' => delivery.id, 'body' => delivery.body, 'attributes' => delivery.attributes }
      end

      def close
        @monitor.synchronize do
          @queues.each_value(&:close)
          @queues.clear
        end
      end
    end
  end
end
