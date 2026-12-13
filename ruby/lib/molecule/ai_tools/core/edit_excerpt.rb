# frozen_string_literal: true

module Molecule
  module Core
    module AiTools
      # Formats merged line ranges within the excerpt budget.
      class ExcerptRenderer
        CONTEXT_LINES = 3
        MAX_LINES = 60
        MAX_LINE_CHARS = 240

        def self.line_offsets(content)
          starts = [0]
          pos = -1
          starts << (pos + 1) while (pos = content.index("\n", pos + 1))
          starts
        end

        def self.merged_line_ranges(spans, line_starts, total_lines)
          spans.each_with_object([]) do |span, ranges|
            from, to = span_line_bounds(span, line_starts, total_lines)
            push_or_merge_range(ranges, from, to)
          end
        end

        def self.span_line_bounds(span, line_starts, total_lines)
          first = line_at(line_starts, span[:start])
          last = line_at(line_starts, [span[:start], span[:end] - 1].max)
          [[1, first - CONTEXT_LINES].max, [total_lines, last + CONTEXT_LINES].min]
        end

        def self.push_or_merge_range(ranges, from, to)
          if ranges.last && from <= ranges.last[:to] + 1
            ranges.last[:to] = [ranges.last[:to], to].max
          else
            ranges << { from:, to: }
          end
        end

        def self.line_at(line_starts, offset)
          lo = 0
          hi = line_starts.length - 1
          while lo < hi
            mid = (lo + hi + 1) >> 1
            line_starts[mid] <= offset ? lo = mid : hi = mid - 1
          end
          lo + 1
        end

        def initialize(lines)
          @lines = lines
          @budget = MAX_LINES
          @rows = []
          @elided = []
        end

        def render(ranges)
          ranges.each { |range| append_range(range[:from], range[:to]) }
          @rows << "… (also edited, not shown: lines #{@elided.join(', ')})" unless @elided.empty?
          @rows.join("\n")
        end

        def numbered(from, to)
          (from..to).map { |num| format_line(num, @lines[num - 1] || '') }
        end

        private

        def format_line(num, text)
          lim = MAX_LINE_CHARS
          shown = text.length > lim ? "#{text[0, lim]}… (+#{text.length - lim} chars)" : text
          "#{num}: #{shown}"
        end

        def append_range(from, to)
          return @elided << (from == to ? from.to_s : "#{from}-#{to}") if @budget <= 0

          @rows << '…' unless @rows.empty?
          size = to - from + 1
          return append_full_range(from, to, size) if size <= @budget

          append_split_range(from, to)
        end

        def append_full_range(from, to, size)
          @rows.concat(numbered(from, to))
          @budget -= size
        end

        def append_split_range(from, to)
          head = [1, (@budget / 2.0).ceil].max
          tail = [0, @budget - head].max
          @rows.concat(numbered(from, from + head - 1))
          gap_from = from + head
          gap_to = to - tail
          @rows << "… (lines #{gap_from}-#{gap_to} not shown)"
          @rows.concat(numbered(gap_to + 1, to)) if tail.positive?
          @budget = 0
        end
      end

      # Line-numbered excerpts returned by `edit_file` and `write_file`.
      module EditExcerpt
        EDIT_EXCERPT_CONTEXT_LINES = ExcerptRenderer::CONTEXT_LINES
        EDIT_EXCERPT_MAX_LINES = ExcerptRenderer::MAX_LINES
        EDIT_EXCERPT_MAX_LINE_CHARS = ExcerptRenderer::MAX_LINE_CHARS
        WRITE_ECHO_MAX_LINES = 40
        WRITE_ECHO_MAX_CHARS = 3000

        class << self
          def count_lines(content)
            content == '' ? 0 : content.split("\n", -1).length
          end

          def changed_span(before, after)
            return nil if before == after

            max = [before.length, after.length].min
            prefix = common_char_prefix(before, after, max)
            suffix = common_char_suffix(before, after, max - prefix)
            { start: prefix, end: after.length - suffix }
          end

          def add_change_span(spans, before, after)
            change = changed_span(before, after)
            return spans unless change

            before_end = before.length - (after.length - change[:end])
            merge_spans(spans, change, before_end, after.length - before.length)
          end

          def render_edit_excerpt(content, spans)
            return '' if spans.empty? || content == ''

            lines = content.split("\n", -1)
            ranges = ExcerptRenderer.merged_line_ranges(spans, ExcerptRenderer.line_offsets(content), lines.length)
            ExcerptRenderer.new(lines).render(ranges)
          end

          def render_small_file(content)
            total = count_lines(content)
            return nil if total.zero? || total > WRITE_ECHO_MAX_LINES || content.length > WRITE_ECHO_MAX_CHARS

            ExcerptRenderer.new(content.split("\n", -1)).numbered(1, total).join("\n")
          end

          private

          def common_char_prefix(before, after, max)
            idx = 0
            idx += 1 while idx < max && before[idx] == after[idx]
            idx
          end

          def common_char_suffix(before, after, max)
            idx = 0
            blen = before.length - 1
            alen = after.length - 1
            idx += 1 while idx < max && before[blen - idx] == after[alen - idx]
            idx
          end

          def merge_spans(spans, change, before_end, delta)
            merged = change.dup
            ctx = { change:, before_end:, delta: }
            out = []
            spans.each { |span| merged = fold_span(out, merged, span, ctx) }
            (out << merged).sort_by { |s| s[:start] }
          end

          def fold_span(out, merged, span, ctx)
            change_start = ctx[:change][:start]
            if span[:end] < change_start
              out << span
              return merged
            end
            return shift_span_after(out, merged, span, ctx[:delta]) if span[:start] > ctx[:before_end]

            combine_span(merged, span, ctx)
          end

          def shift_span_after(out, merged, span, delta)
            out << { start: span[:start] + delta, end: span[:end] + delta }
            merged
          end

          def combine_span(merged, span, ctx)
            new_end = span[:end] > ctx[:before_end] ? span[:end] + ctx[:delta] : ctx[:change][:end]
            { start: [merged[:start], span[:start]].min, end: [merged[:end], new_end].max }
          end
        end
      end
    end
  end
end
