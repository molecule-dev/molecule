# frozen_string_literal: true

require 'json'
require 'time'

module Molecule
  module Providers
    module Reporting
      # Pure 5-field UTC cron matcher and schedule due-ness evaluator.
      module Scheduling
        module_function

        def parse_cron_field(field, low, high)
          out = Set.new
          field.to_s.split(',', -1).each { |part| parse_part(part, field, low, high, out) }
          out
        end

        def cron_matches?(expr, instant)
          fields = expr.to_s.strip.split(/\s+/)
          raise "Unsupported cron expression (expected 5 fields): #{JSON.generate(expr)}" unless fields.length == 5

          utc = instant.getutc
          basic_fields_match?(fields, utc) && day_fields_match?(fields[2], fields[4], utc)
        end

        alias cron_matches cron_matches?

        def schedule_due?(schedule, now)
          cron_expr = schedule[:schedule] || schedule['schedule']
          return false unless cron_matches?(cron_expr, now)

          last_run = schedule[:lastRunAt] || schedule['lastRunAt']
          return true unless last_run

          !ran_in_same_minute?(last_run, now)
        end

        alias is_schedule_due schedule_due?

        def parse_part(part, field, low, high, out)
          range_text, step_text = part.split('/', 2)
          step = parse_step(step_text, field)
          bounds = parse_range(range_text, step_text, field, low, high)
          collect_values(bounds, step, low..high, out)
        end

        def parse_step(step_text, field)
          return 1 if step_text.nil?

          step = parse_js_int(step_text)
          raise "Invalid cron step in field #{JSON.generate(field)}" unless step&.positive?

          step
        end

        def parse_range(range_text, step_text, field, low, high)
          return [low, high] if ['*', ''].include?(range_text)

          bounds = range_bounds(range_text, step_text, high)
          raise "Invalid cron field #{JSON.generate(field)}" unless bounds.all?(Integer)

          bounds
        end

        def range_bounds(range_text, step_text, high)
          if range_text.include?('-')
            left, right = range_text.split('-', 2)
            return [parse_js_int(left), parse_js_int(right)]
          end

          start_val = parse_js_int(range_text)
          [start_val, step_text.nil? ? start_val : high]
        end

        def collect_values(bounds, step, allowed, out)
          value = bounds[0]
          while value <= bounds[1]
            out.add(value) if allowed.cover?(value)
            value += step
          end
        end

        def parse_js_int(text)
          trimmed = text.to_s.strip
          return 0 if trimmed.empty?

          num = Float(trimmed, exception: false)
          return nil unless num&.finite? && (num % 1).zero?

          num.to_i
        end

        def basic_fields_match?(fields, utc)
          parse_cron_field(fields[0], 0, 59).include?(utc.min) &&
            parse_cron_field(fields[1], 0, 23).include?(utc.hour) &&
            parse_cron_field(fields[3], 1, 12).include?(utc.month)
        end

        def day_fields_match?(dom, dow, utc)
          dom_match = parse_cron_field(dom, 1, 31).include?(utc.day)
          dow_match = dow_matches?(dow, utc.wday)
          return dom_match || dow_match if dom != '*' && dow != '*'
          return dom_match if dom != '*'
          return dow_match if dow != '*'

          true
        end

        def dow_matches?(field, day)
          matches = parse_cron_field(field, 0, 7)
          matches.include?(day) || (day.zero? && matches.include?(7))
        end

        def ran_in_same_minute?(last_run, now)
          last = Time.parse(last_run.to_s)
          (last.to_f * 1000 / 60_000).floor == (now.to_f * 1000 / 60_000).floor
        rescue ArgumentError
          false
        end
      end
    end
  end
end
