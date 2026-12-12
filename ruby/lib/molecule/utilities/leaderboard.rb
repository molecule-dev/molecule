# frozen_string_literal: true

require 'time'
require_relative 'leaderboard_store'

module Molecule
  # Filter by UTC window and scope before assigning competition ranks.
  module Leaderboard
    extend LeaderboardStore

    class << self
      def resolve_window(window, now = Time.now)
        return custom(window) if window.is_a?(Hash)

        date = now.getutc.to_date
        first, last = dates(window, date)
        { start: first && utc(first), end: last && utc(last) }
      end

      def in_window?(time, period)
        (!period[:start] || time >= period[:start]) && (!period[:end] || time < period[:end])
      end

      def compute_leaderboard(events:, options:, aggregation: 'sum')
        period = resolve_options(options)
        selected = events.select { |e| e[:scopeKey] == options[:scopeKey] && in_window?(e[:when], period) }
        buckets = selected.group_by { |e| e[:user_id] }
        scores = buckets.map { |user, rows| bucket(user, rows, aggregation, options[:tieBreak]) }
        paginate(rank(scores), options)
      end

      private

      def custom(period)
        %i[start end].each do |key|
          raise ArgumentError, "CustomWindow.#{key} must be a valid Date" unless period[key].is_a?(Time)
        end
        raise ArgumentError, 'CustomWindow.end must be strictly after start' if period[:end] <= period[:start]

        period.slice(:start, :end)
      end

      def resolve_options(options) = resolve_window(options[:window], options.fetch(:now, Time.now))

      def dates(window, date)
        case window
        when 'daily' then [date, date + 1]
        when 'weekly' then week(date - (date.cwday - 1))
        when 'monthly'
          first = Date.new(date.year, date.month, 1)
          [first, first >> 1]
        when 'all-time' then [nil, nil]
        else raise ArgumentError, "Unknown window: #{window}"
        end
      end

      def week(monday) = [monday, monday + 7]
      def utc(date) = Time.utc(date.year, date.month, date.day)

      def bucket(user, rows, aggregation, tie)
        secondary = case tie
                    when 'earliest' then rows.map { |e| e[:when] }.min
                    when 'user_id' then user.encode('UTF-16BE')
                    end
        [user, score(rows, aggregation), secondary]
      end

      def score(rows, aggregation)
        case aggregation
        when 'sum' then rows.sum { |e| e[:value] }
        when 'count' then rows.size
        when 'max' then rows.map { |e| e[:value] }.max
        when 'latest' then latest(rows)
        end
      end

      def latest(rows) = rows.reverse_each.max_by { |e| e[:when] }[:value]
      def ordered(scores) = scores.each_with_index.sort_by { |(_, score, tie), i| [-score, tie, i] }.map(&:first)

      def rank(scores)
        sorted = ordered(scores)
        counts = sorted.map { |entry| entry[1] }.tally
        ranks = {}
        sorted.each_with_index.map do |(user, score), index|
          position = ranks[score] ||= index + 1
          { user_id: user, rank: position, score:, tied: counts[score] > 1 ? true : nil }.compact
        end
      end

      def paginate(rows, options)
        offset = [0, options.fetch(:offset, 0)].max.to_i
        limit = options.fetch(:limit, rows.length)
        unless limit.is_a?(Numeric) && limit.finite? && limit == limit.to_i && limit >= 0
          raise ArgumentError, "limit must be a non-negative integer, got #{limit}"
        end

        rows.drop(offset).take(limit.to_i)
      end
    end
  end
end
