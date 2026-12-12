# frozen_string_literal: true

module Molecule
  module QuizGrading
    # Strict key sets, including optional fields and nested payloads.
    module Schemas
      BOOL = ->(v) { [true, false].include?(v) }
      NUMBER = ->(v) { v.is_a?(Numeric) && v.finite? }
      NONNEGATIVE = ->(v) { NUMBER.call(v) && v >= 0 }
      INDEX = ->(v) { NONNEGATIVE.call(v) && v == v.to_i && v <= (2**53) - 1 }
      ANSWERS = ->(v) { v.is_a?(Array) && !v.empty? && v.all?(String) }
      TEXT = %i[caseInsensitive trim collapseWhitespace accentFold].to_h { |key| [key, BOOL] }.freeze
      FUZZY = TEXT.merge(maxEditDistance: INDEX).freeze
      BLANK = { acceptedAnswers: ANSWERS }.freeze
      BLANKS = lambda do |v|
        v.is_a?(Array) && !v.empty? && v.all? { |item| valid?(item, BLANK) }
      end
      PAYLOADS = {
        'multi-choice' => [{ correctIndices: ->(v) { v.is_a?(Array) && v.all?(&INDEX) },
                             optionCount: ->(v) { INDEX.call(v) && v.positive? } }, { allowPartial: BOOL }],
        'true-false' => [{ correct: BOOL }],
        'type-answer' => [BLANK, { match: ->(v) { valid?(v, {}, FUZZY) } }],
        'fill-blank' => [{ blanks: BLANKS }, { match: ->(v) { valid?(v, {}, TEXT) }, allowPartial: BOOL }],
        'numeric' => [{ correct: NUMBER }, { tolerance: NONNEGATIVE }],
        'matching' => [{ pairs: ->(v) { v.is_a?(Hash) && v.values.all?(String) } }, { allowPartial: BOOL }]
      }.freeze

      module_function

      def valid?(value, required, optional = {})
        return false unless value.is_a?(Hash) && (required.keys - value.keys).empty?

        rules = required.merge(optional)
        value.all? { |key, field| rules.key?(key) && matches?(rules.fetch(key), field) }
      end

      def matches?(rule, value) = rule.is_a?(Class) ? value.is_a?(rule) : rule.call(value)

      def question?(value)
        return false unless value.is_a?(Hash) && PAYLOADS.key?(value[:kind])

        valid?(value, { kind: String, payload: Hash }, id: String, points: NONNEGATIVE, timeLimitMs: NONNEGATIVE) &&
          valid?(value[:payload], *PAYLOADS.fetch(value[:kind]))
      end

      def options?(value) = valid?(value, {}, elapsedMs: NONNEGATIVE, speedBonusMaxFactor: NONNEGATIVE)
      def result?(value) = valid?(value, { is_correct: BOOL, points_earned: NONNEGATIVE }, explanation: String)
    end
  end
end
