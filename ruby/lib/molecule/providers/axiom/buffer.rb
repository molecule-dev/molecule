# frozen_string_literal: true

require_relative 'delivery'

module Molecule
  module Providers
    class Axiom
      # Accessed under the ingester mutex. Account for one newline per serialized event.
      class Buffer
        def initialize(options)
          @batch_size = options.fetch(:max_batch_events, 500).clamp(1, 10_000)
          @batch_bytes = [1024, options.fetch(:max_batch_bytes, 1_000_000)].max
          @capacity = [1, options.fetch(:max_queue_events, 10_000)].max
          @limit = [@batch_bytes, options.fetch(:max_queue_bytes, 32_000_000)].max
          @lines = []
          @bytes = 0
          @counts = { queued: 0, sent: 0, dropped: 0 }
        end

        def stats = @counts.merge(pending: @lines.size)
        def empty? = @lines.empty?
        def ready? = @lines.size >= @batch_size

        def drop(count = 1)
          @counts[:dropped] += count
        end

        def push(line)
          size = line.bytesize + 1
          return drop if @lines.size >= @capacity || size > @batch_bytes || @bytes + size > @limit

          @counts[:queued] += 1
          @lines << line
          @bytes += size
        end

        def take
          batch = []
          total = 0
          while !empty? && batch.length < @batch_size
            size = @lines.first.bytesize + 1
            break if total + size > @batch_bytes

            batch << @lines.shift
            total += size
          end
          @bytes -= total
          batch
        end

        def complete(batch, failed)
          @counts[:sent] += batch.size - failed
          drop(failed)
        end

        def discard
          drop(@lines.size)
          @lines.clear
          @bytes = 0
        end
      end
    end
  end
end
