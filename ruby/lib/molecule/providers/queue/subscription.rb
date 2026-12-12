# frozen_string_literal: true

module Molecule
  module Providers
    # Handlers run outside the queue lock and automatically settle on return.
    module Subscription
      def subscribe(max_messages: 1, **options, &handler)
        stopped = false
        workers = @monitor.synchronize do
          assert_open
          Array.new(max_messages) { Thread.new { consume(handler, options) { stopped || @closed } } }
        end
        unsubscribe(workers) { stopped = true }
      end

      private

      def unsubscribe(workers)
        lambda do
          @monitor.synchronize do
            yield
            @changed.broadcast
          end
          workers.each { |worker| worker.join unless worker == Thread.current }
        end
      end

      def consume(handler, options, &stop)
        loop do
          delivery = receive(**options, max_messages: 1, wait_time_seconds: 60, &stop).first
          return if !delivery && @monitor.synchronize(&stop)

          dispatch(handler, delivery) if delivery
        end
      end

      def dispatch(handler, delivery)
        handler.call(delivery)
        delivery.ack
      rescue StandardError
        delivery.failed
      end
    end
  end
end
