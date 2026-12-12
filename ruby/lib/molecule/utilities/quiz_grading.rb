# frozen_string_literal: true

require_relative 'quiz_schemas'

module Molecule
  # The published scoring contract uses UTF-16 edit distance and fractions before the time bonus.
  module QuizGrading
    FULL = { isCorrect: true, fraction: 1, explanation: 'correct' }.freeze
    ZERO = { isCorrect: false, fraction: 0, explanation: 'incorrect' }.freeze
    GRADERS = { 'multi-choice' => :grade_multi_choice, 'true-false' => :grade_true_false,
                'type-answer' => :grade_type_answer, 'fill-blank' => :grade_fill_blank,
                'numeric' => :grade_numeric, 'matching' => :grade_matching }.freeze
    SPACE = /[\p{Z}\t-\r\uFEFF]+/

    module_function

    def normalize_text(text, options = {})
      text = text.gsub(/\A#{SPACE}|#{SPACE}\z/, '') if options.fetch(:trim, true)
      text = text.gsub(SPACE, ' ') if options.fetch(:collapseWhitespace, true)
      text = text.downcase if options.fetch(:caseInsensitive, true)
      text = text.unicode_normalize(:nfd).delete("\u0300-\u036f") if options.fetch(:accentFold, true)
      text
    end

    def edit_distance(left, right)
      return 0 if left == right

      long, short = [left, right].map { |s| s.encode('UTF-16LE').unpack('v*') }.sort_by(&:length).reverse
      previous = (0..short.length).to_a
      long.each_with_index do |unit, index|
        previous = distance_row(short, unit, index + 1, previous)
      end
      previous.last
    end

    def distance_row(short, unit, start, previous)
      current = [start]
      short.each_with_index do |target, j|
        cost = unit == target ? 0 : 1
        current << [previous[j + 1] + 1, current[j] + 1, previous[j] + cost].min
      end
      current
    end

    def compute_speed_factor(elapsed, limit, max)
      return 1 unless elapsed&.finite? && limit&.finite? && limit.positive? && max.positive?

      1 + (max * [0, 1 - [elapsed, 0].max.fdiv(limit)].max)
    end

    def grader(kind) = GRADERS.fetch(kind) { raise "Unsupported question kind: #{kind}" }

    def grade_answer(question, answer, options = {})
      method = grader(question[:kind])
      row = public_send(method, question[:payload], answer)
      points = question.fetch(:points, 1) * row[:fraction]
      if row[:fraction].positive?
        points *= compute_speed_factor(options[:elapsedMs], question[:timeLimitMs],
                                       options.fetch(:speedBonusMaxFactor, 0.5))
      end
      { is_correct: row[:isCorrect], points_earned: points, explanation: row[:explanation] }
    end

    def grade_true_false(payload, answer) = payload[:correct] == answer ? FULL : ZERO

    def grade_numeric(payload, answer)
      return ZERO.merge(explanation: 'numeric.invalid') unless answer.is_a?(Numeric) && answer.finite?
      return FULL if (answer - payload[:correct]).abs <= payload.fetch(:tolerance, 0)

      ZERO.merge(explanation: 'numeric.outOfTolerance')
    end

    def grade_type_answer(payload, answer)
      match = payload.fetch(:match, {})
      submitted = normalize_text(answer.to_s, match)
      return ZERO if submitted.empty?

      candidates = payload[:acceptedAnswers].map { |v| normalize_text(v, match) }
      return FULL if candidates.include?(submitted)

      distance = match.fetch(:maxEditDistance, 0)
      return ZERO unless distance.positive? && candidates.any? { |s| edit_distance(s, submitted) <= distance }

      FULL.merge(explanation: 'correct.fuzzy')
    end

    def grade_fill_blank(payload, answer)
      match = payload.fetch(:match, {})
      blanks = payload[:blanks]
      correct = blanks.each_with_index.count do |blank, index|
        value = normalize_text(answer[index].to_s, match)
        !value.empty? && blank[:acceptedAnswers].any? { |item| normalize_text(item, match) == value }
      end
      partial(correct, blanks.size, payload)
    end

    def grade_matching(payload, answer)
      pairs = payload[:pairs]
      correct = pairs.count { |key, value| answer && answer[key] == value }
      partial(correct, pairs.size, payload)
    end

    def partial(correct, total, payload)
      return FULL if correct == total
      return ZERO unless payload.fetch(:allowPartial, true) && correct.positive?

      ZERO.merge(fraction: correct.fdiv(total), explanation: 'partial')
    end

    def grade_multi_choice(payload, answer)
      count = payload[:optionCount]
      expected = payload[:correctIndices].to_set
      actual = answer.select { |i| valid_index?(i, count) }.to_set(&:to_i)
      return FULL if expected == actual
      return ZERO unless payload[:allowPartial]

      choice_fraction(expected, actual, count)
    end

    def valid_index?(value, count)
      value.is_a?(Numeric) && value.finite? && value == value.to_i && value.between?(0, count - 1)
    end

    def choice_fraction(expected, actual, count)
      positive = (actual & expected).size.fdiv([expected.size, 1].max)
      negative = (actual - expected).size.fdiv([count - expected.size, 1].max)
      return ZERO if positive <= negative

      ZERO.merge(fraction: positive - negative, explanation: 'partial')
    end
  end
end
