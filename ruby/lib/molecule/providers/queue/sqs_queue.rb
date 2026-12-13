# frozen_string_literal: true

require 'json'
require 'securerandom'
require_relative '../../logger'
require_relative 'delivery'

module Molecule
  module Providers
    # Settles an SQS delivery at most once, allowing retry if a settlement RPC throws.
    class SqsSettlement
      def initialize(client, queue_url, receipt_handle)
        @client = client
        @queue_url = queue_url
        @receipt_handle = receipt_handle
        @lock = Mutex.new
        @settled = false
      end

      def call(action)
        return unless claim_settlement?

        dispatch(action)
      rescue StandardError
        @lock.synchronize { @settled = false }
        raise
      end

      private

      def claim_settlement?
        @lock.synchronize do
          return false if @settled

          @settled = true
        end
      end

      def dispatch(action)
        if action == :ack
          @client.send_command('DeleteMessage', { 'QueueUrl' => @queue_url, 'ReceiptHandle' => @receipt_handle })
        else
          @client.send_command('ChangeMessageVisibility',
                               { 'QueueUrl' => @queue_url, 'ReceiptHandle' => @receipt_handle,
                                 'VisibilityTimeout' => 0 })
        end
      end
    end

    # Helpers for formatting SQS message attributes and building Delivery objects.
    module SqsMessages
      module_function

      def encode_attributes(attributes)
        return nil unless attributes

        attributes.each_with_object({}) do |(key, value), out|
          out[key.to_s] = { 'DataType' => value.is_a?(Numeric) ? 'Number' : 'String', 'StringValue' => value.to_s }
        end
      end

      def build_send_params(queue_url, message, is_fifo)
        id = fetch(message, :id) || SecureRandom.uuid
        dedup = fetch(message, :deduplication_id, :deduplicationId) || (is_fifo ? id : nil)
        params = { 'QueueUrl' => queue_url, 'MessageBody' => JSON.generate(fetch(message, :body)),
                   'MessageAttributes' => encode_attributes(fetch(message, :attributes)),
                   'DelaySeconds' => fetch(message, :delay_seconds, :delaySeconds),
                   'MessageGroupId' => fetch(message, :group_id, :groupId),
                   'MessageDeduplicationId' => dedup }.compact
        [id, params]
      end

      def build_received(client, queue_url, raw)
        count, sent = extract_system_meta(raw['Attributes'] || {})
        settlement = SqsSettlement.new(client, queue_url, raw['ReceiptHandle'])
        Delivery.new(raw['MessageId'] || '', parse_body(raw['Body']),
                     decode_attributes(raw['MessageAttributes']), count,
                     raw['ReceiptHandle'] || '', sent, settlement)
      end

      def extract_system_meta(sys)
        count = (sys['ApproximateReceiveCount'] || '1').to_i
        sent = sys['SentTimestamp'] ? Time.at(sys['SentTimestamp'].to_i / 1000.0).utc : nil
        [count, sent]
      end

      def parse_body(raw_body)
        JSON.parse(raw_body.nil? ? '{}' : raw_body)
      rescue JSON::ParserError
        raw_body
      end

      def decode_attributes(raw_attrs)
        return nil unless raw_attrs

        raw_attrs.transform_values { |entry| entry['StringValue'] || '' }
      end

      def fetch(hash, snake, camel = nil)
        return hash[snake] if hash.key?(snake)
        return hash[snake.to_s] if hash.key?(snake.to_s)
        return hash[camel] if camel && hash.key?(camel)

        camel ? hash[camel.to_s] : nil
      end
    end

    # Concrete SQS queue handle bound to a resolved QueueUrl.
    class SqsQueue
      attr_reader :name

      def initialize(client, queue_name, queue_url)
        @client = client
        @name = queue_name
        @queue_url = queue_url
        @is_fifo = queue_url.end_with?('.fifo')
      end

      def send_message(**message)
        id, params = SqsMessages.build_send_params(@queue_url, message, @is_fifo)
        result = @client.send_command('SendMessage', params)
        result['MessageId'] || id
      end

      alias send send_message

      def send_batch(messages)
        entries = messages.each_with_index.map { |msg, index| build_batch_entry(msg, index) }
        entries.each_slice(10).flat_map do |batch|
          result = @client.send_command('SendMessageBatch', { 'QueueUrl' => @queue_url, 'Entries' => batch })
          (result['Successful'] || []).map { |item| item['MessageId'] || item['Id'] || '' }
        end
      end

      def receive(**options)
        max_messages = [SqsMessages.fetch(options, :max_messages, :maxMessages) || 10, 10].min
        return [] unless max_messages.positive?

        result = @client.send_command('ReceiveMessage', build_receive_params(max_messages, options))
        (result['Messages'] || []).map { |msg| SqsMessages.build_received(@client, @queue_url, msg) }
      end

      def subscribe(**options, &handler)
        active = [true]
        thread = Thread.new { poll_loop(active, options, handler) }
        lambda do
          active[0] = false
          thread.join unless thread == Thread.current
        end
      end

      def size
        result = @client.send_command('GetQueueAttributes',
                                      { 'QueueUrl' => @queue_url,
                                        'AttributeNames' => ['ApproximateNumberOfMessages'] })
        (result.dig('Attributes', 'ApproximateNumberOfMessages') || '0').to_i
      end

      def purge
        @client.send_command('PurgeQueue', { 'QueueUrl' => @queue_url })
        nil
      end

      private

      def build_batch_entry(msg, index)
        _, params = SqsMessages.build_send_params(@queue_url, msg, @is_fifo)
        params.except('QueueUrl').merge('Id' => index.to_s)
      end

      def build_receive_params(max_messages, options)
        wait = SqsMessages.fetch(options, :wait_time_seconds, :waitTimeSeconds)
        vis = SqsMessages.fetch(options, :visibility_timeout, :visibilityTimeout)
        { 'QueueUrl' => @queue_url, 'MaxNumberOfMessages' => max_messages,
          'VisibilityTimeout' => vis, 'WaitTimeSeconds' => wait.nil? ? 0 : wait,
          'MessageAttributeNames' => ['All'], 'MessageSystemAttributeNames' => ['All'] }.compact
      end

      def poll_loop(active, options, handler)
        wait = SqsMessages.fetch(options, :wait_time_seconds, :waitTimeSeconds) || 20
        poll_opts = options.merge(wait_time_seconds: wait)
        poll_once(active, poll_opts, handler) while active[0]
      end

      def poll_once(active, poll_opts, handler)
        receive(**poll_opts).each do |delivery|
          break unless active[0]

          dispatch_delivery(handler, delivery)
        end
      rescue StandardError => e
        Molecule::Logger.error('SQS polling error:', e)
        sleep(5) if active[0]
      end

      def dispatch_delivery(handler, delivery)
        handler.call(delivery)
        delivery.ack
      rescue StandardError => e
        Molecule::Logger.error('SQS message handler error:', e)
      end
    end

    # Lazy SQS queue wrapper resolving the QueueUrl on first operation with backoff on subscribe.
    class SqsLazyQueue
      RECONNECT_INITIAL_S = 1.0
      RECONNECT_MAX_S = 30.0

      attr_reader :name

      def initialize(client, queue_name, &get_url)
        @client = client
        @name = queue_name
        @get_url = get_url
        @cached = nil
        @mutex = Mutex.new
      end

      def send_message(**) = resolved_queue.send_message(**)
      alias send send_message
      def send_batch(messages) = resolved_queue.send_batch(messages)
      def receive(**) = resolved_queue.receive(**)
      def size = resolved_queue.size
      def purge = resolved_queue.purge

      def subscribe(**options, &handler)
        state = { cancelled: false, unsubscribe: nil }
        thread = Thread.new { connect_and_subscribe(state, options, handler) }
        lambda do
          state[:cancelled] = true
          state[:unsubscribe]&.call
          thread.join unless thread == Thread.current
        end
      end

      private

      def resolved_queue
        @mutex.synchronize { @resolved_queue ||= SqsQueue.new(@client, @name, @get_url.call) }
      end

      def connect_and_subscribe(state, options, handler)
        attempt = 0
        until state[:cancelled]
          return if attempt_subscribe?(state, options, handler)

          delay = [RECONNECT_MAX_S, RECONNECT_INITIAL_S * (2**attempt)].min
          attempt += 1
          sleep(delay) unless state[:cancelled]
        end
      end

      def attempt_subscribe?(state, options, handler)
        queue = resolved_queue
        state[:unsubscribe] = queue.subscribe(**options, &handler) unless state[:cancelled]
        true
      rescue StandardError => e
        Molecule::Logger.error(%(SQS subscribe error (queue "#{@name}") — retrying:), e)
        false
      end
    end
  end
end
