# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module Wearable
      # Translates Fitbit sleep payloads and hypnogram segments into normalized Wearable types.
      module FitbitSleepMapper
        STAGE_MAP = {
          'wake' => 'awake', 'awake' => 'awake', 'light' => 'light', 'deep' => 'deep',
          'rem' => 'rem', 'restless' => 'restless', 'asleep' => 'asleep'
        }.freeze

        module_function

        def map_sleep_stage(level) = STAGE_MAP.fetch(level.to_s, 'unknown')

        def from_fitbit_sleep(date, raw)
          (raw[:sleep] || [])
            .map { |entry| map_sleep_session(date, entry) }
            .sort_by { |session| Codec.parse_ms(session[:start]) || 0 }
        end

        def map_sleep_session(date, entry)
          in_bed, asleep = sleep_minutes(entry)
          levels = entry[:levels]
          { id: entry[:logId].to_s, date: non_empty(entry[:dateOfSleep]) || date, start: entry[:startTime],
            end: entry[:endTime], timeInBedMinutes: in_bed, timeAsleepMinutes: asleep,
            efficiency: entry[:efficiency], isMainSleep: entry[:isMainSleep] == true,
            stageSummary: stage_summary(levels&.dig(:summary)),
            segments: map_sleep_segments(levels&.dig(:data)) }.compact
        end

        def sleep_minutes(entry)
          duration_min = (entry[:duration] || 0) / 60_000.0
          in_bed = entry[:timeInBed].nil? ? duration_min.round : entry[:timeInBed]
          efficiency = entry[:efficiency] || 100
          asleep = entry[:minutesAsleep].nil? ? ((duration_min * efficiency) / 100.0).round : entry[:minutesAsleep]
          [in_bed, asleep]
        end

        def stage_summary(summary)
          return nil unless summary.is_a?(Hash)

          wake = summary[:wake] || summary[:awake]
          out = { awakeMinutes: wake&.dig(:minutes), lightMinutes: summary.dig(:light, :minutes),
                  deepMinutes: summary.dig(:deep, :minutes), remMinutes: summary.dig(:rem, :minutes),
                  restlessMinutes: summary.dig(:restless, :minutes) }.compact
          out.empty? ? nil : out
        end

        def map_sleep_segments(data)
          return nil unless data.is_a?(Array)

          data.filter_map { |item| map_sleep_segment(item) }
        end

        def map_sleep_segment(item)
          start_ms = Codec.parse_ms(item[:dateTime])
          secs = item[:seconds]
          return nil unless start_ms && secs.is_a?(Numeric) && secs.finite?

          end_ms = start_ms + (secs * 1000).to_i
          return nil if end_ms.abs > Codec::MAX_DATE_MS

          { stage: map_sleep_stage(item[:level]), start: Codec.iso(start_ms), end: Codec.iso(end_ms),
            durationSeconds: secs }
        end

        def non_empty(value) = value.is_a?(String) && !value.empty? ? value : nil
      end

      # Translates Fitbit activity, heart-rate, and weight payloads into normalized Wearable types.
      module FitbitMapper
        module_function

        def map_sleep_stage(level) = FitbitSleepMapper.map_sleep_stage(level)
        def from_fitbit_sleep(date, raw) = FitbitSleepMapper.from_fitbit_sleep(date, raw)

        def from_fitbit_activity(date, raw)
          summary = raw[:summary] || {}
          { date:, steps: summary[:steps] || 0, distanceMeters: total_distance_meters(summary[:distances]),
            caloriesOut: summary[:caloriesOut] || 0, activeMinutes: total_active_minutes(summary),
            floors: summary[:floors], elevationMeters: summary[:elevation],
            restingHeartRate: summary[:restingHeartRate] }.compact
        end

        def total_active_minutes(summary)
          (summary[:fairlyActiveMinutes] || 0) + (summary[:veryActiveMinutes] || 0) +
            (summary[:lightlyActiveMinutes] || 0)
        end

        def total_distance_meters(distances)
          return 0 unless distances.is_a?(Array) && !distances.empty?

          total = distances.find { |item| item[:activity] == 'total' }
          km = total ? total[:distance] : distances.sum { |item| item[:distance] }
          Codec.normalize_num(km * 1000)
        end

        def from_fitbit_heart_rate(date, raw)
          day = (raw[:'activities-heart'] || []).first
          value = day&.dig(:value) || {}
          zones = map_heart_zones(value[:heartRateZones])
          { date: FitbitSleepMapper.non_empty(day&.dig(:dateTime)) || date,
            restingHeartRate: value[:restingHeartRate], zones: }.compact
        end

        def map_heart_zones(raw_zones)
          return nil unless raw_zones.is_a?(Array)

          raw_zones.filter_map do |zone|
            next if zone[:min].nil? || zone[:max].nil?

            { name: zone[:name] || 'unknown', minBpm: zone[:min], maxBpm: zone[:max],
              minutes: zone[:minutes] || 0, caloriesOut: zone[:caloriesOut] }.compact
          end
        end

        def from_fitbit_weight(raw)
          (raw[:weight] || []).map { |entry| map_weight_entry(entry) }.sort_by { |item| item[:recordedAt] }
        end

        def map_weight_entry(entry)
          recorded_at = "#{entry[:date]}T#{entry[:time] || '00:00:00'}Z"
          { id: entry[:logId]&.to_s, recordedAt: recorded_at,
            date: entry[:date], weightKg: entry[:weight], bodyFatPercent: entry[:fat],
            bmi: entry[:bmi] }.compact
        end
      end
    end
  end
end
