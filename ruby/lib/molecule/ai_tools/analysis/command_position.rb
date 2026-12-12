# frozen_string_literal: true

require_relative 'command_position/boundaries'
require_relative 'command_position/constants'
require_relative 'command_position/heredoc'
require_relative 'command_position/lexer'
require_relative 'command_position/locator'
require_relative 'command_position/splitter'
require_relative 'command_position/wrappers'

module Molecule
  module Core
    module AiTools
      module Analysis
        # Shell command-position parser: splits statements/pipelines, strips wrappers, and locates splice offsets.
        module CommandPosition
          module_function

          def duration_seconds(word)
            Wrappers.duration_seconds(word)
          end

          def ends_in_background?(command)
            Splitter.split_segments(command).last&.dig(:after) == '&'
          end

          singleton_class.alias_method(:ends_in_background, :ends_in_background?)

          def command_segments(command)
            Locator.located_segments_of(command, 0).filter_map { |located| located[:segment] }
          end

          def command_substitutions(command)
            return [] unless command.is_a?(String) && !command.strip.empty?

            subs = Splitter.split_command(command)[:substitutions]
            ordered = subs.sort_by { |item| [item[:start], -item[:end]] }
            outer_substitution_bodies(command, ordered)
          end

          def outer_substitution_bodies(command, ordered)
            bodies = []
            parent_end = -1
            ordered.each do |item|
              next if item[:start] < parent_end

              bodies << command[item[:start]...item[:end]].to_s
              parent_end = item[:end]
            end
            bodies
          end

          def executed_commands(command)
            return [] unless command.is_a?(String) && !command.strip.empty?

            Inspector.executed_commands_of(command, 0)
          end

          def located_command_segments(command)
            Locator.located_segments_of(command, 0)
          end

          def statement_argument_end(command, start_pos, end_pos)
            Boundaries.statement_argument_end(command, start_pos, end_pos)
          end

          def statement_boundary(command, start_pos, end_pos)
            Boundaries.statement_boundary(command, start_pos, end_pos)
          end

          def command_timeout_seconds(command)
            bound = nil
            command_segments(command).each do |segment|
              next if segment[:timeoutSeconds].nil? || segment[:repeated]

              bound = bound.nil? ? segment[:timeoutSeconds] : [bound, segment[:timeoutSeconds]].max
            end
            bound
          end

          def without_timeout_wrapper(command, which = nil, &block)
            matcher = which || block
            return { command: command, seconds: nil } unless matcher

            TimeoutStripper.without_timeout_wrapper(command, matcher)
          end

          def runs_in_command_position?(command, pattern)
            command_segments(command).any? { |segment| pattern.match?(segment[:text]) }
          end

          singleton_class.alias_method(:runs_in_command_position, :runs_in_command_position?)
        end
      end
    end
  end
end
