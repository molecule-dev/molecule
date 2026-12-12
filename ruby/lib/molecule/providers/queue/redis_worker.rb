# frozen_string_literal: true

module Molecule
  module Providers
    # Worker acknowledgements are implicit. Rejections are retried under the existing job lock.
    module RedisWorker
      def subscribe(max_messages: 1, **, &handler)
        signal = Thread::Queue.new
        workers = Array.new([1, max_messages].max) { Thread.new { poll(signal, handler) } }
        cancel = lambda do
          signal.close
          workers.each { |worker| worker.join unless worker == Thread.current }
        end
        @lock.synchronize { @subscriptions << cancel }
        cancel
      end

      def close
        @lock.synchronize { @subscriptions.shift(@subscriptions.size) }.each(&:call)
      end

      private

      def poll(signal, handler)
        check_at = 0
        check_at = poll_once(signal, handler, check_at) until signal.closed?
      end

      def poll_once(signal, handler, check_at)
        next_check = sweep_stalled(check_at)
        signal.pop(timeout: 0.05) unless consume_job?(handler)
        next_check
      rescue StandardError => e
        Bond.get(:logger)&.warn("Redis queue poll error: #{e.message}")
        signal.pop(timeout: 0.25)
        check_at
      end

      def sweep_stalled(check_at)
        return check_at if timestamp < check_at

        run('moveStalledJobsToWait', BullMq::STALLED, 1, @prefix, timestamp, 30_000)
        timestamp + 30_000
      end

      def consume_job?(handler)
        token = SecureRandom.uuid
        id, fields = acquire(token)
        return false unless id

        process_job(id, fields, token, handler)
        true
      end

      def process_job(id, fields, token, handler)
        rejected = false
        item = delivery(id, fields) { |action| rejected = true if action == :nack }
        error = with_renewal(id, token) { handle_message(handler, item) }
        error ||= 'The Redis queue subscriber rejected the message.' if rejected
        return retry_later(id, token, item.receive_count) if error && item.receive_count < 3

        finish(id, token, error)
      end

      def handle_message(handler, item)
        handler.call(item)
        nil
      rescue StandardError
        'The Redis queue subscriber failed.'
      end

      def with_renewal(id, token)
        stop = Thread::Queue.new
        renewer = start_renewal(id, token, stop)
        yield
      ensure
        stop.close
        renewer&.join
      end

      def start_renewal(id, token, stop)
        Thread.new do
          loop do
            stop.pop(timeout: 15)
            break if stop.closed?

            extend_lock(id, token)
          end
        end
      end

      def extend_lock(id, token)
        run('extendLock', ["#{id}:lock", 'stalled'], token, BullMq::LOCK_MS, id)
      rescue StandardError => e
        Bond.get(:logger)&.warn("Redis queue lock renewal error: #{e.message}")
      end
    end
  end
end
