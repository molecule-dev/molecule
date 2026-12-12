# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module Wearable
      # Translates Oura Cloud API v2 payloads into normalized Wearable types.
      module OuraMapper
        SLEEP_PHASE_SEGMENT_SECONDS = 300
        PHASE_MAP = { '1' => 'deep', '2' => 'light', '3' => 'rem', '4' => 'awake' }.freeze

        module_function

        def from_oura_activity(date, entry)
          return { date:, steps: 0, distanceMeters: 0, caloriesOut: 0, activeMinutes: 0 } unless entry

          { date: non_empty(entry[:day]) || date, steps: entry[:steps] || 0,
            distanceMeters: entry[:equivalent_walking_distance] || 0,
            caloriesOut: entry[:total_calories] || 0, activeMinutes: total_active_minutes(entry) }
        end

        def total_active_minutes(entry)
          total_seconds = (entry[:high_activity_time] || 0) + (entry[:medium_activity_time] || 0) +
                          (entry[:low_activity_time] || 0)
          (total_seconds / 60.0).round
        end

        def map_sleep_phase_digit(digit) = PHASE_MAP.fetch(digit.to_s, 'unknown')

        def decode_oura_hypnogram(hypnogram, bedtime_start)
          return nil unless hypnogram.is_a?(String) && !hypnogram.empty?

          anchor = Codec.parse_ms(bedtime_start)
          return nil unless anchor

          coalesce_hypnogram(hypnogram, anchor)
        end

        def coalesce_hypnogram(hypnogram, anchor)
          segments = []
          state = [nil, 0]
          (0..hypnogram.length).each do |idx|
            stage = stage_at(hypnogram, idx)
            next if stage == state[0]

            segments << build_segment(state[0], anchor, state[1], idx) unless state[0].nil?
            state = [stage, idx]
          end
          segments
        end

        def stage_at(hypnogram, idx)
          map_sleep_phase_digit(hypnogram[idx]) if idx < hypnogram.length
        end

        def build_segment(stage, anchor, start_idx, end_idx)
          step_ms = SLEEP_PHASE_SEGMENT_SECONDS * 1000
          { stage:, start: Codec.iso(anchor + (start_idx * step_ms)),
            end: Codec.iso(anchor + (end_idx * step_ms)),
            durationSeconds: (end_idx - start_idx) * SLEEP_PHASE_SEGMENT_SECONDS }
        end

        def from_oura_sleep(date, raw)
          (raw[:data] || [])
            .map { |entry| map_sleep_session(date, entry) }
            .sort_by { |session| Codec.parse_ms(session[:start]) || 0 }
        end

        def map_sleep_session(date, entry)
          sleep_minutes(entry).merge(sleep_details(date, entry)).compact
        end

        def sleep_minutes(entry)
          sleep_secs = entry[:total_sleep_duration] || 0
          bed_secs = entry[:time_in_bed].nil? ? sleep_secs : entry[:time_in_bed]
          { timeInBedMinutes: (bed_secs / 60.0).round, timeAsleepMinutes: (sleep_secs / 60.0).round }
        end

        def sleep_details(date, entry)
          { id: entry[:id].to_s, date: non_empty(entry[:day]) || date, start: entry[:bedtime_start],
            end: entry[:bedtime_end], efficiency: entry[:efficiency],
            isMainSleep: entry[:type] == 'long_sleep', stageSummary: stage_summary(entry),
            segments: decode_oura_hypnogram(entry[:sleep_phase_5_min], entry[:bedtime_start]) }
        end

        def stage_summary(entry)
          out = { awakeMinutes: round_minutes(entry[:awake_time]),
                  lightMinutes: round_minutes(entry[:light_sleep_duration]),
                  deepMinutes: round_minutes(entry[:deep_sleep_duration]),
                  remMinutes: round_minutes(entry[:rem_sleep_duration]) }.compact
          out.empty? ? nil : out
        end

        def round_minutes(seconds)
          (seconds / 60.0).round if seconds.is_a?(Numeric)
        end

        def from_oura_heart_rate(date, raw)
          samples = raw[:data] || []
          min_bpm = samples.filter_map { |sample| sample[:bpm] if positive_num?(sample[:bpm]) }.min
          { date:, restingHeartRate: min_bpm }.compact
        end

        def positive_num?(value) = value.is_a?(Numeric) && value.finite? && value.positive?
        def non_empty(value) = value.is_a?(String) && !value.empty? ? value : nil
      end
    end
  end
end
