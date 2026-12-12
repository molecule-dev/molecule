# frozen_string_literal: true

require 'time'
require_relative '../analysis/support'

module Molecule
  module Core
    module AiTools
      module Playwright
        # Serializes native Playwright attempt action clocks without enabling browser tracing.
        module AttemptTimings
          MAX_STEPS = 2_000

          module_function

          def playwright_attempt_timings(result)
            start_time = Analysis::Support.fetch_key(result, :startTime)
            duration = Analysis::Support.fetch_key(result, :duration)
            steps = Array(Analysis::Support.fetch_key(result, :steps))
            timeline = { version: 1, startTime: format_iso(start_time), durationMs: duration,
                         steps: [], omittedSteps: 0 }
            collect_steps(steps, compute_cutoff(steps, start_time, duration), timeline)
            timeline
          end

          def compute_cutoff(steps, start_time, duration)
            after_hooks = steps.find do |step|
              Analysis::Support.fetch_key(step, :category) == 'hook' &&
                Analysis::Support.fetch_key(step, :title) == 'After Hooks'
            end
            return epoch_ms(Analysis::Support.fetch_key(after_hooks, :startTime)) if after_hooks

            base = epoch_ms(start_time)
            base && duration.is_a?(Numeric) && duration.finite? ? base + duration : nil
          end

          def collect_steps(root_steps, cutoff, timeline)
            pending = root_steps.map { |step| { step: step, parent: nil } }.reverse
            until pending.empty?
              item = pending.pop
              idx = record_step(item[:step], item[:parent], cutoff, timeline)
              enqueue_children(item[:step], idx, pending)
            end
          end

          def record_step(step, parent, cutoff, timeline)
            idx = timeline[:steps].length
            if idx < MAX_STEPS
              timeline[:steps] << build_step_entry(step, parent, cutoff)
            else
              timeline[:omittedSteps] += 1
            end
            idx
          end

          def build_step_entry(step, parent, cutoff)
            duration = Analysis::Support.fetch_key(step, :duration)
            start_time = Analysis::Support.fetch_key(step, :startTime)
            unfinished = duration.is_a?(Numeric) && duration.negative?
            entry = {
              parent: parent, category: Analysis::Support.fetch_key(step, :category),
              startTime: format_iso(start_time),
              durationMs: step_duration_ms(duration, start_time, cutoff, unfinished),
              failed: step_failed?(step)
            }
            attach_optional_step_fields(entry, step, unfinished)
          end

          def step_failed?(step)
            err = Analysis::Support.fetch_key(step, :error)
            !err.nil? && err != false
          end

          def attach_optional_step_fields(entry, step, unfinished)
            entry[:unfinished] = true if unfinished
            loc = copy_location(Analysis::Support.fetch_key(step, :location))
            entry[:location] = loc if loc
            entry
          end

          def step_duration_ms(duration, start_time, cutoff, unfinished)
            return duration unless unfinished

            step_ms = epoch_ms(start_time)
            return nil if cutoff.nil? || step_ms.nil?

            elapsed = cutoff - step_ms
            return nil unless elapsed.finite? && elapsed >= 0

            elapsed == elapsed.to_i ? elapsed.to_i : elapsed
          end

          def copy_location(loc)
            return nil unless loc.is_a?(Hash)

            %i[file line column].to_h { |key| [key, Analysis::Support.fetch_key(loc, key)] }
          end

          def enqueue_children(step, idx, pending)
            children = Array(Analysis::Support.fetch_key(step, :steps))
            parent_idx = idx < MAX_STEPS ? idx : nil
            (children.length - 1).downto(0) { |pos| pending << { step: children[pos], parent: parent_idx } }
          end

          def epoch_ms(value)
            temporal = temporal_epoch_ms(value)
            return temporal unless temporal.nil?
            return value.to_f if value.is_a?(Numeric) && value.finite?
            return Time.iso8601(value).to_f * 1000.0 if value.is_a?(String)

            nil
          rescue ArgumentError
            nil
          end

          def temporal_epoch_ms(value)
            return value.to_f * 1000.0 if value.is_a?(Time)
            return value.to_time.to_f * 1000.0 if defined?(DateTime) && value.is_a?(DateTime)

            nil
          end

          def format_iso(value)
            millis = epoch_ms(value)
            return nil if millis.nil? || !millis.finite?

            Time.at(millis / 1000.0).utc.iso8601(3)
          rescue RangeError, ArgumentError
            nil
          end
        end
      end
    end
  end
end
