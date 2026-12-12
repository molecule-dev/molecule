# frozen_string_literal: true

require_relative 'buffer'
require_relative 'serializer'

module Molecule
  module Providers
    class Axiom
      # A single delivery worker drains the bounded queue without blocking request threads.
      class Ingester
        attr_reader :dataset

        def initialize(token: ENV.fetch('AXIOM_TOKEN', nil), dataset: ENV.fetch('AXIOM_DATASET', nil), **options)
          @dataset = dataset.to_s.strip unless token.to_s.strip.empty? || dataset.to_s.strip.empty?
          @delivery = Delivery.new(@dataset, token.to_s.strip, options) if enabled?
          configure(options)
        end

        def enabled? = !dataset.nil?
        def stats = @mutex.synchronize { @buffer.stats }

        def ingest(event)
          return unless enabled?

          doc = @stamp.merge(event)
          doc[:_time] ||= Time.now.utc.iso8601(3)
          doc = @before_send.call(doc) if @before_send
          enqueue(Serializer.dump(doc)) if doc
          nil
        rescue StandardError
          @mutex.synchronize { @buffer.drop }
          nil
        end

        def flush
          @mutex.synchronize do
            return unless @worker

            @force = true
            @wake.broadcast
            @wake.wait(@mutex) while @worker && @force
          end
        end

        def shutdown(deadline_ms: 5000)
          thread = @mutex.synchronize do
            @closed = true
            @buffer.discard if deadline_ms <= 0
            @wake.broadcast
            @worker
          end
          return unless thread
          return if thread.join([0, deadline_ms].max / 1000.0)

          thread.kill.join
          @mutex.synchronize { @buffer.discard }
        end

        private

        def configure(options)
          @mutex = Mutex.new
          @wake = ConditionVariable.new
          @buffer = Buffer.new(options)
          @interval = [50, options.fetch(:flush_interval_ms, 2000)].max / 1000.0
          @retries = [0, options.fetch(:max_retries, 4)].max
          @stamp = stamp(options)
          @before_send = options[:before_send]
        end

        def stamp(options)
          fields = { env: ENV.fetch('NODE_ENV', nil) }.merge(options.slice(:service, :env, :region, :version))
          fields.merge(options.fetch(:stamp, {})).compact.reject { |_, v| v == '' }
        end

        def enqueue(line)
          @mutex.synchronize do
            return @buffer.drop if @closed

            @buffer.push(line)
            @worker ||= Thread.new { work } unless @buffer.empty?
            @wake.broadcast if @buffer.ready?
          end
        end

        def work
          loop do
            break unless wait_for_batch

            drain
          end
        ensure
          @mutex.synchronize do
            @worker = nil if @worker == Thread.current
            @wake.broadcast
          end
        end

        def wait_for_batch
          @mutex.synchronize do
            @force = false if @buffer.empty?
            @wake.broadcast
            return @worker = nil if @buffer.empty?

            @wake.wait(@mutex, @interval) unless @closed || @force || @buffer.ready?
            !@buffer.empty?
          end
        end

        def drain
          loop do
            lines, retries = @mutex.synchronize { [@buffer.take, @closed ? 0 : @retries] }
            break if lines.empty?
            break unless deliver(lines, retries) || @closed
          end
          @mutex.synchronize do
            @force = false
            @wake.broadcast
          end
        end

        def deliver(lines, retries)
          success, failed = @delivery.send_batch(lines, retries)
          success
        ensure
          @mutex.synchronize { @buffer.complete(lines, failed || lines.size) }
        end
      end
    end
  end
end
