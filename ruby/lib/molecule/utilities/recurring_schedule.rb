# frozen_string_literal: true

require 'date'
require 'time'

module Molecule
  # Expand a recurrence in UTC. Count applies to the whole series before windowing.
  class RecurringSchedule
    DAYS = %w[MO TU WE TH FR SA SU].freeze
    FREQUENCIES = %w[DAILY WEEKLY MONTHLY YEARLY].freeze

    def initialize(rule)
      raise ArgumentError, 'RecurrenceRule must be an object' unless rule.is_a?(Hash)

      @rule = rule.transform_keys(&:to_sym)
      @frequency = @rule.fetch(:frequency, 'undefined')
      raise ArgumentError, "Invalid frequency: #{@frequency}" unless FREQUENCIES.include?(@frequency)

      @seed = parse(@rule[:startDate], "Invalid startDate: #{@rule.fetch(:startDate, 'undefined')}")
      @date = @seed.to_date
      validate
    end

    def next_occurrence(after = @seed, max_occurrences: 1000)
      lower = parse(after, 'after must be a valid ISO date string or Date')
      return if max_occurrences < 1

      each { |time| return time.iso8601(3) if time >= lower }
      nil
    end

    def expand(start:, finish:, max_occurrences: 1000)
      message = 'OccurrenceWindow.start and end must be valid ISO date strings'
      lower = parse(start, message)
      upper = parse(finish, message)
      return [] if upper <= lower

      each.lazy.take_while { |time| time < upper }.select { |time| time >= lower }
          .take([max_occurrences, 1].max).map { |time| time.iso8601(3) }.to_a
    end

    def each(&)
      return enum_for(__method__) unless block_given?

      times = dates.lazy.map { |date| at_seed_time(date) }
      times = times.take_while { |time| time <= @until } if @until
      times = times.take(@rule[:count]) if @rule[:count]
      times.each(&)
    end

    private

    def dates
      return enum_for(__method__) unless block_given?

      100_000.times do |period|
        candidates(period * @interval).each do |date|
          yield date if date >= @date
        end
      end
    end

    def validate
      @interval = positive(:interval) || 1
      positive(:count)
      @until = parse(@rule[:until], "Invalid until: #{@rule[:until]}") if @rule.key?(:until)
      validate_calendar
    end

    def validate_calendar
      @days = list(:byDay) { |day| DAYS.include?(day) }
      @dates = list(:byMonthDay, @date.day) { |day| day.is_a?(Integer) && day.abs.between?(1, 31) }
      @months = list(:byMonth, @date.month) { |month| month.is_a?(Integer) && month.between?(1, 12) }
    end

    def positive(key)
      return unless @rule.key?(key)

      value = @rule[key]
      return value if value.is_a?(Integer) && value.positive?

      raise ArgumentError, "#{key} must be a positive integer, got #{value}"
    end

    def list(key, fallback = nil)
      values = Array(@rule[key])
      return Array(fallback) if values.empty?

      label = key == :byDay ? key : "#{key} value"
      values.each { |item| raise ArgumentError, "Invalid #{label}: #{item}" unless yield item }
      raise ArgumentError, "Duplicate #{key} values: #{values.join(', ')}" unless values.uniq == values

      values
    end

    def parse(value, message)
      return value.getutc if value.is_a?(Time)
      return Time.utc(value.year, value.month, value.day) if value.is_a?(Date)

      input = value.to_s
      date = input.include?('T') ? DateTime.iso8601(input) : Date.iso8601(input)
      date.to_datetime.to_time.utc
    rescue ArgumentError
      raise ArgumentError, message
    end

    def at_seed_time(date)
      Time.utc(date.year, date.month, date.day, @seed.hour, @seed.min, @seed.sec + @seed.subsec)
    end

    def candidates(step)
      case @frequency
      when 'DAILY' then [@date + step]
      when 'WEEKLY' then weekly(step)
      when 'MONTHLY' then monthly(@date >> step)
      when 'YEARLY' then @months.sort.flat_map { |month| monthly(Date.new(@date.year + step, month)) }
      end
    end

    def weekly(step)
      anchor = @date + (step * 7)
      return [anchor] if @days.empty?

      monday = anchor - (anchor.cwday - 1)
      @days.map { |name| monday + DAYS.index(name) }.sort
    end

    def monthly(date)
      @dates.filter_map do |day|
        next unless Date.valid_date?(date.year, date.month, day)

        candidate = Date.new(date.year, date.month, day)
        candidate if @days.empty? || @days.include?(DAYS[candidate.cwday - 1])
      end.sort
    end
  end
end
