# frozen_string_literal: true

module Molecule
  module HTTP
    # A caller can cancel one or more outstanding requests through a shared signal.
    class AbortError < StandardError
      def initialize
        super('This operation was aborted')
      end
    end

    # Each request owns its blocking worker. Only that worker is stopped on cancellation.
    class Signal
      def initialize
        @lock = Mutex.new
        @waiting = []
        @aborted = false
      end

      def abort
        @lock.synchronize do
          @aborted = true
          @waiting.each { |queue| queue << :abort }
        end
      end

      def aborted? = @lock.synchronize { @aborted }

      def run(&block)
        queue = Thread::Queue.new
        register(queue)
        worker = Thread.new { execute(queue, block) }
        kind, value = queue.pop
        raise AbortError if kind == :abort
        raise value if kind == :error

        value
      ensure
        @lock.synchronize { @waiting.delete(queue) }
        worker&.kill&.join
      end

      private

      def register(queue)
        @lock.synchronize do
          raise AbortError if @aborted

          @waiting << queue
        end
      end

      def execute(queue, block)
        queue << [:success, block.call]
      rescue StandardError => e
        queue << [:error, e]
      end
    end
  end
end
