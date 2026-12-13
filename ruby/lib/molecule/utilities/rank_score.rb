# frozen_string_literal: true

require 'time'

module Molecule
  # Vote totals, recency and Wilson lower confidence bound ranking.
  module RankScore
    Z = 1.2815515655446
    ALGORITHMS = { 'hn' => :hn_score, 'reddit-hot' => :reddit_hot_score, 'reddit-best' => :reddit_best_score,
                   'reddit-controversial' => :reddit_controversial_score, 'recency' => :recency_score,
                   'score' => :pure_score }.freeze

    module_function

    def rank_score(algorithm, item, context)
      method = ALGORITHMS.fetch(algorithm) { raise ArgumentError, "rank-score: unknown algorithm: #{algorithm}" }
      public_send(method, item, context)
    end

    def to_epoch_ms(value)
      return value if value.is_a?(Numeric) && value.finite?

      ((value.is_a?(Time) ? value : Time.parse(value)).to_r * 1000).to_i
    rescue ArgumentError, TypeError
      raise TypeError, "rank-score: invalid timestamp: #{value}"
    end

    def hours_between(start, finish) = (finish - start).fdiv(3_600_000)
    def sign(number) = number <=> 0
    def pure_score(item, _context = nil) = item.fetch(:ups) - item.fetch(:downs)

    def hn_score(item, context)
      ([0, pure_score(item)].max - 1) * recency_score(item, context)
    end

    def recency_score(item, context)
      hours = hours_between(to_epoch_ms(item.fetch(:createdAt)), to_epoch_ms(context.fetch(:now)))
      1.0 / (([0, hours].max + 2)**context.fetch(:gravity, 1.8))
    end

    def reddit_hot_score(item, context)
      score = pure_score(item)
      age = to_epoch_ms(context.fetch(:now)) - to_epoch_ms(item.fetch(:createdAt))
      (sign(score) * Math.log10([score.abs, 1].max)) - age.fdiv(45_000_000)
    end

    def reddit_best_score(item, _context = nil)
      total = item.fetch(:ups) + item.fetch(:downs)
      return 0 if total.zero?

      wilson_bound(item.fetch(:ups).fdiv(total), total)
    end

    def wilson_bound(ratio, total)
      correction = (Z**2) / total
      margin = Z * Math.sqrt(((ratio * (1 - ratio)) + (correction / 4)) / total)
      [0, (ratio + (correction / 2) - margin) / (1 + correction)].max
    end

    def reddit_controversial_score(item, _context = nil)
      low, high = item.values_at(:ups, :downs).minmax
      low.positive? ? (high + low) * low.fdiv(high) : 0
    end
  end
end
