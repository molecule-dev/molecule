# frozen_string_literal: true

require_relative 'command_position'
require_relative 'output_filter_safety'

module Molecule
  module Core
    module AiTools
      module Analysis
        # Detects removable output-cutting filter chains piped after a runner invocation.
        module OutputFilter
          CUTTING_FILTERS = Set.new(%w[awk cut grep head sed tail]).freeze

          module_function

          def output_filter_after_runner(command, runs = nil, occurrence = 1, &block)
            matcher = runs || block
            return nil unless command.is_a?(String) && !command.strip.empty? && matcher && occurrence >= 1

            entries = CommandPosition.located_command_segments(command)
            runner_at = runner_index(entries, matcher, occurrence)
            return nil unless runner_at

            build_filter_result(command, entries, runner_at)
          end

          def runner_index(entries, matcher, occurrence)
            runners = entries.each_with_index.filter_map do |entry, idx|
              idx if entry[:segment] && matcher.call(entry[:segment])
            end
            runners[occurrence - 1]
          end

          def build_filter_result(command, entries, runner_at)
            runner = entries[runner_at]
            return nil if runner.nil? || runner[:end].nil?

            chain = collect_cutting_chain(entries, runner_at)
            first = chain.first
            last = chain.last
            return nil unless valid_terminal_chain?(first, last)

            slice_filter(command, runner[:end], first[:start], last[:end])
          end

          def collect_cutting_chain(entries, runner_at)
            chain = []
            ((runner_at + 1)...entries.length).each do |idx|
              entry = entries[idx]
              break unless cutting_stage?(entry)

              chain << entry
              break unless entry[:terminator].to_s.strip == '|'
            end
            chain
          end

          def cutting_stage?(entry)
            return false unless entry && entry[:separator].to_s.strip == '|'

            segment = entry[:segment]
            segment && CUTTING_FILTERS.include?(segment[:program]) && OutputFilterSafety.output_only_filter?(segment)
          end

          def valid_terminal_chain?(first, last)
            return false unless first && last
            return false if last[:terminator].to_s.strip == '|'

            !first[:start].nil? && !last[:end].nil?
          end

          def slice_filter(command, runner_end, first_start, last_end)
            stage = command[first_start...last_end].to_s
            {
              stage: stage,
              pipe: "| #{stage}",
              command: "#{command[0...runner_end]}#{command[last_end..]}"
            }
          end
        end
      end
    end
  end
end
