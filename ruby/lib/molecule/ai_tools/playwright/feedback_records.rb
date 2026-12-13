# frozen_string_literal: true

module Molecule
  module Core
    module AiTools
      module Playwright
        # Serial-group closure helpers for Playwright `--last-failed` test-id records.
        module FeedbackRecords
          module_function

          def with_serial_groups(ids, groups)
            out = []
            seen = Set.new
            Array(ids).each do |test_id|
              members = Array(groups).find { |group| group.include?(test_id) } || [test_id]
              members.each do |member|
                next unless seen.add?(member)

                out << member
              end
            end
            out
          end

          def join_serial_groups(known, seen)
            groups = Array(known).map(&:dup)
            Array(seen).each do |group|
              overlapping, rest = groups.partition { |members| members.any? { |id| group.include?(id) } }
              joined = (overlapping.flatten + group).uniq
              groups = rest + [joined]
            end
            groups.select { |group| group.length > 1 }
          end
        end
      end
    end
  end
end
