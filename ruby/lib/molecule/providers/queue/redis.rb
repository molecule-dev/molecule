# frozen_string_literal: true

require 'digest/sha1'
require_relative 'delivery'
require_relative 'bull_mq'
require_relative 'redis_worker'

module Molecule
  module Providers
    # Peeking leaves jobs in the waiting list until explicitly acknowledged.
    class RedisChannel
      include BullMq
      include RedisWorker

      attr_reader :name

      def initialize(client, prefix, name)
        raise ArgumentError, 'Queue name cannot contain :' if name.include?(':')

        @lock = Mutex.new
        @subscriptions = []
        @redis = client
        @prefix = "#{prefix}:#{name}:"
        @name = name
      end

      def send_message(body:, id: nil, attributes: nil, delay_seconds: 0, **options)
        id ||= options[:deduplication_id] || SecureRandom.uuid
        raise ArgumentError, 'Custom Id cannot be integers' if id.match?(/\A(?:0|[1-9]\d*)\z/)

        envelope = { __molecule_queue_envelope: 1, body: }
        envelope[:attributes] = attributes if attributes
        enqueue(id, JSON.generate(envelope), (delay_seconds * 1000).round)
      end

      def send_batch(messages) = messages.map { |message| send_message(**message) }

      def receive(max_messages: 10, visibility_timeout: nil, **)
        if visibility_timeout
          Bond.get(:logger)&.warn('RedisQueue#receive is a peek operation; visibilityTimeout is ignored')
        end
        return [] unless max_messages.positive?

        waiting(max_messages, 0)
      end

      def oldest = waiting(1, 1).first

      def size
        @redis.pipelined do |batch|
          %w[wait paused active].each { |key| batch.llen(@prefix + key) }
          batch.zcard("#{@prefix}delayed")
        end.sum
      end

      def purge = run('drain', %w[wait paused delayed prioritized repeat], @prefix, '0')

      def delete
        close
        run('pause', %w[wait paused meta prioritized events delayed marker], 'paused')
        loop do
          remaining = run('obliterate', ['meta', ''], 1000, 'force')
          break if remaining.zero?

          raise 'Failed to delete Redis queue' if remaining.negative?
        end
      end

      private

      def waiting(limit, ascending)
        lists = run('getJobs', [''], 0, limit - 1, ascending, 5, 'wait', 'paused')
        lists.flatten(1).map do |id, fields|
          delivery(id, fields) { |action| remove(id) if action == :ack }
        end
      end

      def delivery(id, fields, &settle)
        job = Hash[*fields]
        data = JSON.parse(job.fetch('data'))
        wrapped = data.is_a?(Hash) && data['__molecule_queue_envelope'] == 1
        body = wrapped ? data['body'] : data
        attributes = data['attributes'] if wrapped
        sent = Time.at(job.fetch('timestamp').to_i / 1000.0)
        Delivery.new(id, body, attributes, job.fetch('atm', 0).to_i + 1, id, sent, settle)
      end
    end

    # Share a Redis connection across queue handles and release it on shutdown.
    class RedisQueue
      def initialize(url: ENV.fetch('REDIS_URL', nil), prefix: 'molecule:queue:', **options)
        require 'redis'
        @client = Redis.new(**redis_options(url, options))
        @prefix = prefix
        @queues = {}
        @mutex = Mutex.new
      end

      def queue(name, **_options)
        @mutex.synchronize { @queues[name] ||= RedisChannel.new(@client, @prefix, name) }
      end
      alias create_queue queue

      def send_message(name, **message) = queue(name).send_message(**message)
      def list_queues = @mutex.synchronize { @queues.keys }
      def ping = @client.ping

      def close
        @mutex.synchronize { @queues.values }.each(&:close)
        @client.close
      end

      def delete_queue(name)
        queue(name).delete
        @mutex.synchronize { @queues.delete(name) }
      end

      def receive(name)
        item = queue(name).oldest
        return unless item

        item.ack
        { 'id' => item.id, 'body' => item.body, 'attributes' => item.attributes }
      end

      private

      def redis_options(url, options)
        return { url:, **options } unless url.to_s.empty?

        opts = { host: ENV.fetch('REDIS_HOST', 'localhost'), port: ENV.fetch('REDIS_PORT', '6379').to_i }
        password = ENV.fetch('REDIS_PASSWORD', nil)
        opts[:password] = password unless password.to_s.empty?
        opts.merge(options)
      end
    end
  end
end
