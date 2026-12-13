# frozen_string_literal: true

require 'date'
require 'tzinfo'

module Molecule
  module Providers
    module Cron
      # Parses, validates and computes next occurrences for 5- and 6-field cron expressions.
      module Expression
        RANGES = [0..59, 0..59, 0..23, 1..31, 1..12, 0..7].freeze
        MONTHS = {
          'jan' => 1, 'feb' => 2, 'mar' => 3, 'apr' => 4, 'may' => 5, 'jun' => 6,
          'jul' => 7, 'aug' => 8, 'sep' => 9, 'oct' => 10, 'nov' => 11, 'dec' => 12,
          'january' => 1, 'february' => 2, 'march' => 3, 'april' => 4, 'june' => 6,
          'july' => 7, 'august' => 8, 'september' => 9, 'october' => 10, 'november' => 11, 'december' => 12
        }.freeze
        WEEKDAYS = {
          'sun' => 0, 'mon' => 1, 'tue' => 2, 'wed' => 3, 'thu' => 4, 'fri' => 5, 'sat' => 6,
          'sunday' => 0, 'monday' => 1, 'tuesday' => 2, 'wednesday' => 3,
          'thursday' => 4, 'friday' => 5, 'saturday' => 6
        }.freeze
        NUMBER_RE = /\A\d+\z/

        module_function

        def valid?(expression)
          !parse(expression).nil?
        end

        def parse(expression)
          return nil unless expression.is_a?(String)

          parts = expression.strip.split(/\s+/)
          return nil unless [5, 6].include?(parts.length)

          fields = parts.length == 5 ? ['0', *parts] : parts
          build_schedule(fields)
        end

        def build_schedule(fields)
          parsed = fields.each_with_index.map { |raw, idx| parse_field(raw, idx) }
          return nil if parsed.any?(&:nil?)

          {
            sec: parsed[0], min: parsed[1], hour: parsed[2], dom: parsed[3], month: parsed[4],
            dow: normalize_dow(parsed[5]), dom_wild: fields[3] == '*', dow_wild: fields[5] == '*'
          }
        end

        def normalize_dow(values)
          values.map { |v| v == 7 ? 0 : v }.uniq.sort
        end

        def parse_field(raw, idx)
          aliases = field_aliases(idx)
          values = Set.new
          raw.split(',', -1).each do |part|
            expanded = expand_part(part, RANGES[idx], aliases)
            return nil unless expanded

            values.merge(expanded)
          end
          values.empty? ? nil : values.to_a.sort
        end

        def field_aliases(idx) = { 4 => MONTHS, 5 => WEEKDAYS }.fetch(idx, {})

        def expand_part(part, range, aliases)
          return nil if part.empty?

          base, step_str, extra = part.split('/', -1)
          step = parse_step(step_str, extra)
          return nil unless step

          bounds = parse_bounds(base, range, aliases, !step_str.nil?)
          bounds ? (bounds[0]..bounds[1]).step(step).to_a : nil
        end

        def parse_step(step_str, extra)
          return nil if extra
          return 1 if step_str.nil?

          NUMBER_RE.match?(step_str) && step_str.to_i.positive? ? step_str.to_i : nil
        end

        def parse_bounds(base, range, aliases, stepped)
          return [range.begin, range.end] if base == '*'
          return parse_range(base, range, aliases) if base.include?('-')

          val = parse_atom(base, range, aliases)
          return nil unless val

          [val, stepped ? range.end : val]
        end

        def parse_range(base, range, aliases)
          left, right, extra = base.split('-', -1)
          return nil if extra

          a = parse_atom(left, range, aliases)
          b = parse_atom(right, range, aliases)
          a && b && a <= b ? [a, b] : nil
        end

        def parse_atom(token, range, aliases)
          lower = token.downcase
          val = if aliases.key?(lower)
                  aliases[lower]
                else
                  (NUMBER_RE.match?(lower) ? lower.to_i : nil)
                end
          val && range.cover?(val) ? val : nil
        end

        def next_run(expression, from: Time.now.utc, timezone: nil)
          schedule = parse(expression)
          return nil unless schedule

          NextRunSearch.new(schedule, timezone).find(from)
        end
      end

      # Calendar search locating the next timestamp matching a parsed cron schedule.
      class NextRunSearch
        def initialize(schedule, timezone)
          @s = schedule
          @zone = timezone && !timezone.empty? && timezone != 'UTC' ? TZInfo::Timezone.get(timezone) : nil
        end

        def find(from)
          start = to_local(Time.at(from.to_i + 1).utc)
          cur = start_tuple(start)
          max_year = start.year + 8
          while cur[0] <= max_year
            result = advance_to_match(cur)
            return result if result.is_a?(Time)

            cur = result
          end
          nil
        end

        def start_tuple(start) = [start.year, start.month, start.day, start.hour, start.min, start.sec]

        private

        def to_local(utc_time) = @zone ? @zone.to_local(utc_time) : utc_time.utc

        def advance_to_match(cur)
          step = advance_month(cur) || advance_day(cur) || advance_hour(cur) ||
                 advance_min(cur) || advance_sec(cur)
          return step if step

          build_time(cur) || [cur[0], cur[1], cur[2], cur[3], cur[4], cur[5] + 1]
        end

        def advance_month(cur)
          return nil if @s[:month].include?(cur[1])

          nxt = @s[:month].find { |m| m > cur[1] }
          nxt ? [cur[0], nxt, 1, 0, 0, 0] : [cur[0] + 1, @s[:month].first, 1, 0, 0, 0]
        end

        def advance_day(cur)
          days = Date.civil(cur[0], cur[1], -1).day
          return next_month_start(cur) if cur[2] > days
          return nil if day_matches?(cur[0], cur[1], cur[2])

          cur[2] < days ? [cur[0], cur[1], cur[2] + 1, 0, 0, 0] : next_month_start(cur)
        end

        def next_month_start(cur)
          cur[1] == 12 ? [cur[0] + 1, 1, 1, 0, 0, 0] : [cur[0], cur[1] + 1, 1, 0, 0, 0]
        end

        def day_matches?(year, month, day)
          dom_ok = @s[:dom].include?(day)
          dow_ok = @s[:dow].include?(Date.civil(year, month, day).wday)
          return dom_ok || dow_ok if !@s[:dom_wild] && !@s[:dow_wild]

          dom_ok && dow_ok
        end

        def advance_hour(cur)
          return nil if @s[:hour].include?(cur[3])

          nxt = @s[:hour].find { |h| h > cur[3] }
          nxt ? cur[0, 3] + [nxt, 0, 0] : cur[0, 2] + [cur[2] + 1, 0, 0, 0]
        end

        def advance_min(cur)
          return nil if @s[:min].include?(cur[4])

          nxt = @s[:min].find { |m| m > cur[4] }
          nxt ? cur[0, 4] + [nxt, 0] : cur[0, 3] + [cur[3] + 1, 0, 0]
        end

        def advance_sec(cur)
          return nil if @s[:sec].include?(cur[5])

          nxt = @s[:sec].find { |s| s > cur[5] }
          nxt ? cur[0, 5] + [nxt] : cur[0, 4] + [cur[4] + 1, 0]
        end

        def build_time(cur)
          return Time.utc(*cur) unless @zone

          @zone.local_time(*cur).utc
        rescue TZInfo::PeriodNotFound
          nil
        rescue TZInfo::AmbiguousTime
          @zone.local_to_utc(Time.utc(*cur), true)
        end
      end
    end
  end
end
