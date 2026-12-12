# frozen_string_literal: true

require 'securerandom'

module Molecule
  module Testing
    # Mock database connection delegating queries to a MockDatabase pool.
    class MockDatabaseConnection
      def initialize(pool)
        @pool = pool
      end

      def query(text, values = nil)
        @pool.query(text, values)
      end

      def release
        nil
      end
    end

    # Mock database transaction extending connection with commit/rollback no-ops.
    class MockDatabaseTransaction < MockDatabaseConnection
      def commit
        nil
      end

      def rollback
        nil
      end
    end

    # In-memory mock database pool with persistent and FIFO one-shot query results.
    class MockDatabase
      attr_reader :queries, :transaction

      def initialize
        @queries = []
        @next_result = { rows: [], rowCount: 0 }
        @once_queue = []
        @connection = MockDatabaseConnection.new(self)
        @transaction = MockDatabaseTransaction.new(self)
      end

      def query_result=(result)
        @next_result = result
      end

      def enqueue_query_result(result)
        @once_queue << result
      end

      def reset
        @queries.clear
        @next_result = { rows: [], rowCount: 0 }
        @once_queue.clear
      end

      def query(text, values = nil)
        @queries << (values.nil? ? { text: } : { text:, values: })
        @once_queue.empty? ? @next_result : @once_queue.shift
      end

      def connect
        @connection
      end

      def end
        nil
      end

      def stats
        { total: 1, idle: 1, waiting: 0 }
      end
    end

    # In-memory mock cache provider with tag invalidation and get_or_set.
    class MockCache
      attr_reader :store

      def initialize
        @store = {}
        @tag_index = {}
      end

      def reset
        @store.clear
        @tag_index.clear
      end

      def get(key)
        entry = @store[key]
        entry ? entry[:value] : nil
      end

      def set(key, value, options = nil)
        tags = options.is_a?(Hash) ? (options[:tags] || options['tags']) : nil
        @store[key] = { value:, tags: }
        tags&.each { |tag| (@tag_index[tag] ||= Set.new).add(key) }
        nil
      end

      def delete(key)
        existed = @store.key?(key)
        @store.delete(key)
        existed
      end

      def has?(key)
        @store.key?(key)
      end

      def get_many(keys)
        keys.each_with_object({}) do |key, acc|
          acc[key] = @store[key][:value] if @store.key?(key)
        end
      end

      def set_many(entries, options = nil)
        entries.each { |key, value| set(key, value, options) }
        nil
      end

      def delete_many(keys)
        keys.count { |key| !@store.delete(key).nil? }
      end

      def invalidate_tag(tag)
        keys = @tag_index.delete(tag)
        keys&.each { |key| @store.delete(key) }
        nil
      end

      def clear
        reset
      end

      def close
        nil
      end

      def get_or_set(key, factory = nil, options = nil, &block)
        return @store[key][:value] if @store.key?(key)

        value = block ? block.call : factory.call
        set(key, value, options)
        value
      end
    end

    # In-memory mock email transport capturing sent messages and injecting failures.
    class MockEmail
      attr_reader :sent_messages

      def initialize
        @sent_messages = []
        @next_error = nil
      end

      def reset
        @sent_messages.clear
        @next_error = nil
      end

      def fail_next(error)
        @next_error = error
      end

      def send_mail(message)
        if @next_error
          err = @next_error
          @next_error = nil
          raise err
        end
        @sent_messages << message
        build_send_result(message)
      end

      private

      def build_send_result(message)
        raw_to = message[:to] || message['to']
        to_list = raw_to.is_a?(Array) ? raw_to : [raw_to]
        accepted = to_list.map { |addr| addr.is_a?(String) ? addr : (addr[:address] || addr['address']) }
        { accepted:, rejected: [], messageId: "mock-#{SecureRandom.uuid}", response: 'OK' }
      end
    end
  end
end
