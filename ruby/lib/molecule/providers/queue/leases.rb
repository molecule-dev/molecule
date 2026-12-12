# frozen_string_literal: true

module Molecule
  module Providers
    # Group ordering and lease transitions are serialized with queue creation and deletion.
    module Leases
      private

      def lease(limit, timeout, now)
        blocked = @messages.select { |message| message.leased?(now) }.to_set(&:group)
        batch = []
        @messages.dup.each do |message|
          break if batch.size >= limit
          next unless available?(message, blocked, now)

          batch << message.lease(now, timeout, &method(:settle))
        end
        batch
      end

      def available?(message, blocked, now)
        return false if message.leased?(now)
        return discard(message) unless message.retained?(now, @options[:message_retention_seconds])
        return false if @options[:fifo] && !blocked.add?(message.group)
        return false if message.visible > now

        message.count < @maximum || dead_letter(message)
      end

      def discard(message)
        @messages.delete(message)
        nil
      end

      def dead_letter(message)
        discard(message)
        target = @options.dig(:dead_letter_queue, :name)
        message.forward(@owner.queue(target)) if target && target != name
        nil
      end

      def redelivery_delay(action)
        @options.fetch(action == :failed ? :handler_failure_redelivery_delay_seconds : :redelivery_delay_seconds)
      end

      def settle(message, token, action)
        @monitor.synchronize do
          return unless @messages.include?(message) && message.receipt == token

          if action == :ack
            discard(message)
          else
            message.release(redelivery_delay(action))
          end
          @changed.broadcast
        end
        nil
      end

      def wake_at(deadline, now)
        times = @messages.map { |message| message.leased?(now) ? message.expires : message.visible }
        [deadline, *times.select { |time| time > now }].min
      end
    end
  end
end
