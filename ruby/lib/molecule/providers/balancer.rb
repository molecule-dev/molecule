# frozen_string_literal: true

require 'monitor'

module Molecule
  module Providers
    # Round-robin cursors are per host. Health and drain state follow the endpoint.
    class Balancer
      DEFAULT_UPSTREAM_FAILURE_COOLDOWN_MS = 10_000

      CLOCK = -> { Process.clock_gettime(Process::CLOCK_MONOTONIC, :millisecond) }

      def initialize(failure_cooldown_ms: DEFAULT_UPSTREAM_FAILURE_COOLDOWN_MS, now: CLOCK)
        @cooldown = [0, failure_cooldown_ms.floor].max
        @now = now
        @lock = Monitor.new
        reset
      end

      def name = 'default'
      def upstream_key(member) = "#{member.fetch(:host)}:#{member.fetch(:port)}"

      def reset
        @lock.synchronize do
          @cursor = Hash.new(0)
          @failures = {}
          @draining = Set.new
        end
        nil
      end

      def pick(host, members)
        raise ArgumentError, 'pickUpstream: the upstream set is empty' if members.empty?
        return members.first if members.one?

        @lock.synchronize do
          start = @cursor[host]
          index = next_index(members, start)
          @cursor[host] = (index + 1) % members.size
          members[index]
        end
      end

      def pick_retry(host, avoid, members)
        raise ArgumentError, 'pickRetryUpstream: the upstream set is empty' if members.empty?
        return members.first if members.one?

        @lock.synchronize do
          candidates = alternatives(members, @cursor[host], upstream_key(avoid))
          next members.first if candidates.empty?

          chosen = candidates.find { |item| fresh?(item) } || candidates.first
          advance(host, members, chosen)
          chosen
        end
      end

      def note_failure(member)
        @lock.synchronize { @failures[upstream_key(member)] = @now.call }
        nil
      end

      def note_success(member)
        @lock.synchronize { @failures.delete(upstream_key(member)) }
        nil
      end

      def suspect?(member)
        @lock.synchronize do
          at = @failures[upstream_key(member)]
          !at.nil? && @now.call - at < @cooldown
        end
      end

      def draining?(member)
        @lock.synchronize { member[:draining] == true || @draining.include?(upstream_key(member)) }
      end

      def mark_draining(key)
        @lock.synchronize { @draining.add(key) }
        nil
      end

      def clear_draining(key)
        @lock.synchronize { @draining.delete(key) }
        nil
      end

      alias is_draining draining?
      alias is_suspect suspect?

      private

      def next_index(members, start)
        size = members.length
        offset = size.times.find { |i| fresh?(members[(start + i) % size]) }
        (start + (offset || 0)) % size
      end

      def advance(host, members, chosen)
        @cursor[host] = (members.index { |item| item.equal?(chosen) } + 1) % members.size
      end

      def alternatives(members, start, key)
        members.rotate([start, members.length].min).reject { |item| upstream_key(item) == key }
      end

      def fresh?(member) = !is_suspect(member) && !is_draining(member)
    end
  end
end
