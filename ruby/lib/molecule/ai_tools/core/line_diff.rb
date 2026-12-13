# frozen_string_literal: true

module Molecule
  module Core
    module AiTools
      # Exact LCS and bounded patience-LIS line diff counts for file-writing tools.
      module LineDiff
        MAX_DIFF_CELLS = 1 << 22

        class << self
          def diff_line_count(old_lines, new_lines)
            old_len = old_lines.length
            new_len = new_lines.length
            shared = [old_len, new_len].min
            prefix = common_prefix_len(old_lines, new_lines, shared)
            suffix = common_suffix_len(old_lines, new_lines, shared - prefix)
            common = prefix + suffix + lcs_length(
              old_lines[prefix...(old_len - suffix)],
              new_lines[prefix...(new_len - suffix)]
            )
            { added: new_len - common, removed: old_len - common }
          end

          private

          def common_prefix_len(old_lines, new_lines, limit)
            idx = 0
            idx += 1 while idx < limit && old_lines[idx] == new_lines[idx]
            idx
          end

          def common_suffix_len(old_lines, new_lines, limit)
            idx = 0
            olen = old_lines.length - 1
            nlen = new_lines.length - 1
            idx += 1 while idx < limit && old_lines[olen - idx] == new_lines[nlen - idx]
            idx
          end

          def lcs_length(left, right)
            return 0 if left.empty? || right.empty?
            return ordered_common_lines(left, right) if left.length * right.length > MAX_DIFF_CELLS

            rows, cols = right.length > left.length ? [right, left] : [left, right]
            run_two_row_lcs(rows, cols)
          end

          def run_two_row_lcs(rows, cols)
            previous = Array.new(cols.length + 1, 0)
            current = Array.new(cols.length + 1, 0)
            rows.each do |line|
              step_lcs_row(line, cols, previous, current)
              previous, current = current, previous
            end
            previous[cols.length]
          end

          def step_lcs_row(line, cols, previous, current)
            cols.each_with_index do |col_line, idx|
              j = idx + 1
              current[j] = line == col_line ? previous[j - 1] + 1 : [previous[j], current[j - 1]].max
            end
          end

          def ordered_common_lines(left, right)
            positions = unique_positions(left)
            tails = []
            right.each do |line|
              at = positions[line]
              next unless at

              insert_patience_tail(tails, at)
            end
            tails.length
          end

          def unique_positions(lines)
            counts = Hash.new(0)
            lines.each { |line| counts[line] += 1 }
            positions = {}
            lines.each_with_index { |line, idx| positions[line] = idx if counts[line] == 1 }
            positions
          end

          def insert_patience_tail(tails, value)
            lo = 0
            hi = tails.length
            while lo < hi
              mid = (lo + hi) >> 1
              tails[mid] < value ? lo = mid + 1 : hi = mid
            end
            tails[lo] = value
          end
        end
      end
    end
  end
end
