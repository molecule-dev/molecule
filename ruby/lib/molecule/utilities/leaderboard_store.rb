# frozen_string_literal: true

require_relative '../database'

module Molecule
  # Persist source events and replace complete windows using the bonded store.
  module LeaderboardStore
    EVENTS = 'leaderboard_events'
    ROLLUPS = 'leaderboard_rollups'

    def record_metric(user, metric, value, time = Time.now, scope_key = nil)
      unless value.is_a?(Numeric) && value.finite?
        raise ArgumentError, "recordMetric value must be finite, got #{value}"
      end

      Database.create(EVENTS, user_id: user, metric:, value:, scope_key:, occurred_at: time)
      nil
    end

    def delete_events(metric, scope_key = nil)
      where = [condition('metric', metric)]
      where << condition('scope_key', scope_key) unless scope_key.nil?
      Database.delete_many(EVENTS, where)
      nil
    end

    def get_leaderboard(options, aggregation = 'sum')
      compute_leaderboard(events: fetch_events(options), options:, aggregation:)
    end

    def rollup_leaderboard(options, aggregation = 'sum')
      full = options.except(:limit, :offset)
      ranked = get_leaderboard(full, aggregation)
      window = resolve_window(options[:window], options.fetch(:now, Time.now))
      save_rollup(ranked, options, window)
      ranked
    end

    private

    def save_rollup(ranked, options, window)
      attrs = rollup_key(options, window)
      Database.delete_many(ROLLUPS, attrs.map { |key, value| condition(key.to_s, value) })
      attrs[:window_end] = window[:end] || Time.at(8_640_000_000_000).utc
      ranked.each { |entry| Database.create(ROLLUPS, attrs.merge(entry.except(:tied))) }
    end

    def rollup_key(options, window)
      kind = options[:window].is_a?(Hash) ? 'custom' : options[:window]
      { metric: options[:metric], window_kind: kind,
        window_start: window[:start] || Time.at(0).utc, scope_key: options[:scopeKey] }
    end

    def fetch_events(options)
      Database.find_many(EVENTS, where: event_conditions(options)).map { |row| decode(row) }
    end

    def event_conditions(options)
      period = resolve_options(options)
      where = [condition('metric', options[:metric])]
      where << condition('occurred_at', period[:start], '>=') if period[:start]
      where << condition('occurred_at', period[:end], '<') if period[:end]
      where << condition('scope_key', options[:scopeKey])
      where
    end

    def decode(row)
      time = row.fetch('occurred_at')
      { user_id: row.fetch('user_id'), value: row.fetch('value'), scopeKey: row['scope_key'],
        when: time.is_a?(Time) ? time : Time.iso8601(time) }
    end

    def condition(field, value, operator = '=')
      value.nil? ? { field:, operator: 'is_null' } : { field:, value:, operator: }
    end
  end
end
