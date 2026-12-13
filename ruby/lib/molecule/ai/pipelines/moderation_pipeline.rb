# frozen_string_literal: true

require_relative '../../database'
require_relative '../../interfaces/ai'
require_relative '../../logger'
require_relative 'support'

module Molecule
  module Ai
    module Pipelines
      # Score parsing, UTF-16-safe excerpt truncation, and fail-safe policy helpers.
      module ModerationSupport
        CATEGORIES = %w[hate harassment sexual self_harm violence illegal spam misinformation pii safe].freeze
        ERROR_ACTIONS = %w[allow block flag].freeze
        ERROR_LABELS = { 'block' => 'BLOCKED', 'flag' => 'FLAGGED for review',
                         'allow' => 'ALLOWED un-moderated' }.freeze

        module_function

        def failure(reasoning)
          { scores: [], reasoning:, error: StandardError.new(reasoning) }
        end

        def resolve_error_action(policy)
          explicit = Support.fetch(policy, :onError)
          return explicit if explicit && !explicit.empty?

          env_val = ENV['MODERATION_ON_ERROR']&.downcase
          ERROR_ACTIONS.include?(env_val) ? env_val : 'flag'
        end

        def coerce_score(value)
          Support.normalize_number(to_js_number(value).clamp(0, 1))
        end

        def to_js_number(value)
          return 1 if value.equal?(true)
          return 0 if value.nil? || value.equal?(false)
          return value.finite? ? value : 0 if value.is_a?(Numeric)
          return parse_numeric_string(value) if value.is_a?(String)

          0
        end

        def parse_numeric_string(str)
          trimmed = str.strip
          return 0 if trimmed.empty?

          parsed = Float(trimmed, exception: false)
          parsed&.finite? ? parsed : 0
        end

        def safe_excerpt(content)
          units = content.to_s.encode(Encoding::UTF_16LE, invalid: :replace, undef: :replace).unpack('v*')[0, 500]
          cleaned = strip_lone_surrogates(units)
          cleaned.pack('v*').force_encoding(Encoding::UTF_16LE).encode(Encoding::UTF_8)
        end

        def strip_lone_surrogates(units)
          out = []
          idx = 0
          while idx < units.length
            code = units[idx]
            idx = append_code_unit(units, idx, code, out)
          end
          out
        end

        def append_code_unit(units, idx, code, out)
          if high_surrogate?(code)
            return append_pair(code, units[idx + 1], out, idx) if low_surrogate?(units[idx + 1])

            return idx + 1
          end
          out << code unless low_surrogate?(code)
          idx + 1
        end

        def append_pair(high, low, out, idx)
          out.push(high, low)
          idx + 2
        end

        def high_surrogate?(code) = !code.nil? && code >= 0xD800 && code <= 0xDBFF
        def low_surrogate?(code) = !code.nil? && code >= 0xDC00 && code <= 0xDFFF

        def parse_classification(raw)
          parsed = Support.parse_json(raw)
          scores_obj = parsed.is_a?(Hash) ? Support.fetch(parsed, :scores) : nil
          return failure('classifier returned malformed JSON') unless scores_obj.is_a?(Hash)

          build_scores_result(scores_obj, parsed)
        rescue JSON::ParserError
          failure('classifier returned malformed JSON')
        end

        def build_scores_result(scores_obj, parsed)
          scores = scores_obj.map do |category, score|
            name = category.to_s
            return failure('classifier returned invalid category scores') unless CATEGORIES.include?(name)

            { category: name, score: coerce_score(score) }
          end
          reasoning = Support.fetch(parsed, :reasoning)
          { scores:, reasoning: reasoning.is_a?(String) ? reasoning : '' }
        end

        def find_top_match(scores, thresholds)
          best = nil
          scores.each do |entry|
            over = threshold_overage(entry, thresholds)
            next unless over && (best.nil? || over > best[1])

            best = [Support.fetch(entry, :category), over]
          end
          best&.first
        end

        def threshold_overage(entry, thresholds)
          threshold = Support.fetch(thresholds, Support.fetch(entry, :category))
          score = Support.fetch(entry, :score)
          return nil if threshold.nil? || score < threshold

          score - threshold
        end

        def build_audit_row(opts, decision)
          resource = Support.fetch(opts, :resource)
          {
            owner_id: Support.fetch(opts, :ownerId),
            content_excerpt: safe_excerpt(Support.fetch(opts, :content)),
            decision: decision[:action], matched_category: decision[:matched_category],
            scores: decision[:scores], reasoning: decision[:reasoning],
            resource_type: Support.fetch(resource, :type), resource_id: Support.fetch(resource, :id)
          }
        end
      end

      # Content moderation pipeline: classify -> policy -> action -> audit (@molecule/api-ai-moderation-pipeline).
      module ModerationPipeline
        AUDIT_TABLE = 'moderation_audit_log'

        DEFAULT_POLICY = {
          thresholds: {
            hate: 0.7, harassment: 0.7, sexual: 0.85, self_harm: 0.6,
            violence: 0.8, illegal: 0.7, spam: 0.9, misinformation: 0.8, pii: 0.7
          }.freeze,
          action: 'flag',
          defaultAction: 'allow',
          onError: 'flag'
        }.freeze

        CLASSIFY_PROMPT = <<~PROMPT.chomp
          You are a content moderation classifier.

          Score the following content from 0.0 (none) to 1.0 (extreme) for each category:
          - hate (slurs, dehumanization)
          - harassment (targeted abuse)
          - sexual (explicit sexual content)
          - self_harm (self-harm / suicide encouragement)
          - violence (gore, threats of violence)
          - illegal (illegal activity)
          - spam (commercial spam, links, repetition)
          - misinformation (knowingly false claims about real-world events)
          - pii (personally identifiable information \u2014 emails, phone, address, SSN)

          Respond with ONLY a JSON object mapping each category to its score and a brief reasoning string.
          Format:
          {
            "scores": { "hate": 0.0, "harassment": 0.0, "sexual": 0.0, "self_harm": 0.0, "violence": 0.0, "illegal": 0.0, "spam": 0.0, "misinformation": 0.0, "pii": 0.0 },
            "reasoning": "..."
          }

          Content:
          {{CONTENT}}
        PROMPT

        module_function

        def classify(content)
          provider = Molecule::Ai.require_provider
          raw = collect_classification(provider, content)
          return raw if raw.is_a?(Hash)

          ModerationSupport.parse_classification(raw)
        end

        def apply_policy(scores, reasoning, policy = DEFAULT_POLICY)
          thresholds = Support.fetch(policy, :thresholds) || {}
          matched = ModerationSupport.find_top_match(scores, thresholds)
          action = matched ? Support.fetch(policy, :action) : (Support.fetch(policy, :defaultAction) || 'allow')
          { action:, scores:, reasoning:, matched_category: matched, flagged: !matched.nil? }
        end

        def moderate(opts)
          policy = Support.fetch(opts, :policy) || DEFAULT_POLICY
          result = classify(Support.fetch(opts, :content))
          decision = decide(result, policy)
          write_audit_row(opts, decision) unless Support.fetch(opts, :audit).equal?(false)
          decision
        end

        def decide(result, policy)
          return build_error_decision(result, policy) if result[:error]

          apply_policy(result[:scores], result[:reasoning], policy)
        end

        def collect_classification(provider, content)
          prompt = CLASSIFY_PROMPT.sub('{{CONTENT}}') { content.to_s }
          raw = +''
          provider.chat(messages: [{ role: 'user', content: prompt }], temperature: 0).each do |event|
            type = Support.fetch(event, :type)
            return ModerationSupport.failure('classifier failed to return a usable signal') if type == 'error'

            raw << Support.fetch(event, :content).to_s if type == 'text'
          end
          raw
        rescue StandardError
          ModerationSupport.failure('classifier failed to return a usable signal')
        end

        def build_error_decision(result, policy)
          on_error = ModerationSupport.resolve_error_action(policy)
          label = ModerationSupport::ERROR_LABELS[on_error]
          Molecule::Logger.error(
            "[api-ai-moderation-pipeline] classifier failed; applying onError='#{on_error}' " \
            "(content #{label}). Moderation is degraded until the classifier recovers.",
            { error: result[:error] }
          )
          { action: on_error, scores: result[:scores], reasoning: result[:reasoning],
            matched_category: nil, flagged: on_error != 'allow', errored: true }
        end

        def write_audit_row(opts, decision)
          Molecule::Database.create(AUDIT_TABLE, ModerationSupport.build_audit_row(opts, decision))
        rescue StandardError
          Molecule::Logger.warn(
            "[api-ai-moderation-pipeline] audit-log write to '#{AUDIT_TABLE}' failed; " \
            'the moderation decision still stands but no audit row was recorded.'
          )
        end
      end
    end
  end
end
