# frozen_string_literal: true

require 'time'

module Molecule
  # SuperMemo 2 scheduling uses elapsed days, independent of local DST changes.
  module SpacedRepetition
    DEFAULT_EASE_FACTOR = 2.5
    MIN_EASE_FACTOR = 1.3

    module_function

    def initial_sm2_state(now = Time.now)
      { ease_factor: DEFAULT_EASE_FACTOR, interval_days: 0, repetitions: 0, lapses: 0, next_review: now.dup }
    end

    def review_sm2(state, quality, now: Time.now)
      raise ArgumentError unless (0..5).cover?(quality) && quality.is_a?(Integer)

      ease = adjusted_ease(state.fetch(:ease_factor), 5 - quality)
      repetitions = quality < 3 ? 0 : state.fetch(:repetitions) + 1
      days = interval(repetitions, state.fetch(:interval_days), ease)
      { ease_factor: ease, repetitions:, interval_days: days,
        lapses: state.fetch(:lapses) + (quality < 3 ? 1 : 0), next_review: now + (days * 86_400) }
    end

    def adjusted_ease(previous, delta)
      [MIN_EASE_FACTOR, previous + (0.1 - (delta * (0.08 + (delta * 0.02))))].max
    end

    def interval(repetitions, previous, ease)
      return 1 if repetitions < 2
      return 6 if repetitions == 2

      (previous * ease).round
    end
  end
end
