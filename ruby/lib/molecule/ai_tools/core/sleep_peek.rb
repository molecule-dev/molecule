# frozen_string_literal: true

require_relative 'part2_bridge'

module Molecule
  module Core
    module AiTools
      # Detects leading `sleep` peeks used to hand-poll a background task's log.
      module SleepPeek
        MIN_PEEK_SLEEP_SECONDS = 5

        class << self
          def leading_sleep_peek(command)
            return nil unless command.is_a?(String)

            first = first_sleep_segment(command)
            return nil unless first

            seconds = sum_sleep_durations(Support.lookup(first[:segment], :args))
            return nil if seconds.nil? || seconds < MIN_PEEK_SLEEP_SECONDS

            slice_after_sleep(command, first[:start], seconds)
          end

          private

          def first_sleep_segment(command)
            located = Part2Bridge.call_part2(:Analysis, :CommandPosition, :located_command_segments, command) { [] }
            first = located.first
            return nil unless first && !first[:start].nil? && !first[:segment].nil?
            return nil unless Support.lookup(first[:segment], :program) == 'sleep'

            first
          end

          def sum_sleep_durations(args)
            total = 0.0
            Array(args).each do |arg|
              part = Part2Bridge.call_part2(:Analysis, :CommandPosition, :duration_seconds, arg) do
                Part2Fallbacks.duration_seconds(arg)
              end
              return nil if part.nil?

              total += part
            end
            total == total.to_i ? total.to_i : total
          end

          def slice_after_sleep(command, start_idx, seconds)
            end_idx = find_sleep_terminator(command, start_idx)
            return nil if end_idx.nil?

            at = end_idx
            at += 1 while at < command.length && /[;&\s]/.match?(command[at])
            { seconds:, rest: command[at..].to_s.strip }
          end

          def find_sleep_terminator(command, start_idx)
            (start_idx...command.length).each do |idx|
              ch = command[idx]
              return nil if ch == '|'
              return idx if [';', "\n", '&'].include?(ch)
            end
            command.length
          end
        end
      end
    end
  end
end
