# frozen_string_literal: true

require 'json'
require_relative '../../logger'
require_relative '../../secrets'
require_relative 'sqs_client'
require_relative 'sqs_queue'

module Molecule
  module Providers
    # Builds SQS CreateQueue attributes including FIFO and dead-letter redrive policies.
    module SqsQueueOptions
      module_function

      def build_attributes(options, get_dlq_arn)
        attrs = scalar_attributes(options)
        dlq = fetch(options, :dead_letter_queue, :deadLetterQueue)
        if dlq
          attrs['RedrivePolicy'] = JSON.generate(
            deadLetterTargetArn: get_dlq_arn.call(fetch(dlq, :name)),
            maxReceiveCount: fetch(dlq, :max_receive_count, :maxReceiveCount)
          )
        end
        attrs
      end

      def scalar_attributes(options)
        attrs = {}
        vis = fetch(options, :visibility_timeout, :visibilityTimeout)
        attrs['VisibilityTimeout'] = vis.truncate.to_s unless vis.nil?
        retention = fetch(options, :message_retention_seconds, :messageRetentionSeconds)
        attrs['MessageRetentionPeriod'] = retention.to_s if retention
        max_size = fetch(options, :max_message_size, :maxMessageSize)
        attrs['MaximumMessageSize'] = max_size.to_s if max_size
        attrs
      end

      def fetch(hash, snake, camel = nil)
        return hash[snake] if hash.key?(snake)
        return hash[snake.to_s] if hash.key?(snake.to_s)
        return hash[camel] if camel && hash.key?(camel)

        camel ? hash[camel.to_s] : nil
      end
    end

    # AWS SQS queue provider matching @molecule/api-queue-sqs.
    class SqsQueueProvider
      def initialize(**options)
        @auto_create = SqsQueueOptions.fetch(options, :auto_create_queues, :autoCreateQueues) == true
        @client = options[:client] || build_client(options)
        @queues = {}
        @queue_urls = {}
        @mutex = Mutex.new
      end

      def queue(name)
        @mutex.synchronize do
          @queues[name] ||= SqsLazyQueue.new(@client, name) { resolve_queue_url(name) }
        end
      end

      def list_queues
        result = @client.send_command('ListQueues', {})
        (result['QueueUrls'] || []).map { |url| url.split('/').last || url }
      end

      def create_queue(name, **options)
        payload = build_create_payload(name, options)
        result = @client.send_command('CreateQueue', payload)
        @mutex.synchronize { @queue_urls[name] = result.fetch('QueueUrl') }
        queue(name)
      end

      def build_create_payload(name, options)
        attrs = SqsQueueOptions.build_attributes(options, method(:resolve_queue_arn))
        fifo = options[:fifo] || name.end_with?('.fifo')
        attrs['FifoQueue'] = 'true' if fifo
        queue_name = fifo && !name.end_with?('.fifo') ? "#{name}.fifo" : name
        { 'QueueName' => queue_name, 'Attributes' => attrs.empty? ? nil : attrs }.compact
      end
      private :build_create_payload

      def delete_queue(name)
        url = resolve_queue_url(name)
        @client.send_command('DeleteQueue', { 'QueueUrl' => url })
        @mutex.synchronize do
          @queues.delete(name)
          @queue_urls.delete(name)
        end
        nil
      end

      def send_message(name, **) = queue(name).send_message(**)
      def close = @client.destroy

      private

      def build_client(options)
        key = SqsQueueOptions.fetch(options, :access_key_id, :accessKeyId)
        secret = SqsQueueOptions.fetch(options, :secret_access_key, :secretAccessKey)
        creds = key && secret ? { access_key_id: key, secret_access_key: secret } : nil
        SqsClient.new(region: options[:region], endpoint: options[:endpoint],
                      credentials: creds, transport: options[:transport])
      end

      def resolve_queue_url(name)
        cached = @mutex.synchronize { @queue_urls[name] }
        return cached if cached

        fetch_or_create_url(name)
      end

      def fetch_or_create_url(name)
        url = @client.send_command('GetQueueUrl', { 'QueueName' => name }).fetch('QueueUrl')
        @mutex.synchronize { @queue_urls[name] = url }
      rescue StandardError => e
        return auto_create_url(name) if @auto_create && queue_missing_error?(e)

        log_missing_queue_error(name, e)
        raise
      end

      def auto_create_url(name)
        Molecule::Logger.warn(
          %(SQS queue "#{name}" does not exist — auto-creating a standard queue (autoCreateQueues is enabled))
        )
        url = @client.send_command('CreateQueue', { 'QueueName' => name }).fetch('QueueUrl')
        @mutex.synchronize { @queue_urls[name] = url }
      end

      def log_missing_queue_error(name, error)
        Molecule::Logger.error(
          %(SQS getQueueUrl error for queue "#{name}" — the queue must already exist in AWS. ) \
          'Create it via createQueue(), the AWS console, or infrastructure-as-code, or pass ' \
          '{ autoCreateQueues: true } to createProvider() to create it automatically:',
          error
        )
      end

      def queue_missing_error?(error)
        error.respond_to?(:name) && error.name == 'QueueDoesNotExist'
      end

      def resolve_queue_arn(name)
        url = resolve_queue_url(name)
        res = @client.send_command('GetQueueAttributes', { 'QueueUrl' => url, 'AttributeNames' => ['QueueArn'] })
        res.dig('Attributes', 'QueueArn')
      end

      Secrets.register_package('@molecule/api-queue-sqs')
    end
  end
end
