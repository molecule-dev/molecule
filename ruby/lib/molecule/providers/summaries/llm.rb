# frozen_string_literal: true

require_relative 'cache'
require_relative 'text'

module Molecule
  module Providers
    module Summaries
      # Accumulate token usage across replies while preserving extra fields from the first one.
      class Conversation
        attr_reader :usage

        def initialize(adapter, input, model)
          @ai = adapter
          @messages = [{ role: 'user', content: input.fetch(:text) }]
          @options = input.slice(:signal).merge(model: input[:model] || model, stream: false).compact
        end

        def complete(system, **options)
          text = +''
          @ai.chat(**@options, **options, messages: @messages.dup, system:).each do |event|
            case event[:type]
            when 'text' then text << event[:content]
            when 'done' then charge(event[:usage])
            when 'error' then raise "AI summarization failed: #{event[:message]}"
            end
          end
          text
        end

        def retry_with(answer, prompt)
          @messages << { role: 'assistant', content: answer.empty? ? '(no answer)' : answer }
          @messages << { role: 'user', content: prompt }
        end

        private

        def charge(counts)
          return unless counts

          @usage ||= counts.merge(inputTokens: 0, outputTokens: 0)
          %i[inputTokens outputTokens].each { |key| @usage[key] += counts.fetch(key) }
        end
      end

      # A separate conversation per request keeps retries local to the caller.
      class Llm
        def initialize(ai_provider: nil, model: nil)
          @provider = ai_provider
          @model = model
        end

        def name = 'llm'

        def summarize(input)
          chat = Conversation.new(resolve(input), input, @model)
          sentences = input[:sentences] || (input[:format] == 'tldr' ? 1 : 0)
          return Capped.new(chat, input, sentences).summarize if sentences.nonzero? || input[:maxWords]&.nonzero?

          { summary: chat.complete(prompt(input)).strip, usage: chat.usage }.compact
        end

        private

        def resolve(input)
          return @provider if @provider && !@provider.is_a?(String)

          require_relative '../../interfaces/ai'
          named = input[:provider] || @provider
          return Molecule::Ai.require_provider if named.to_s.empty?

          Molecule::Ai.provider_by_name(named) ||
            raise("AI provider \"#{named}\" is not bonded. Bond it before summarizing.")
        end

        def prompt(input)
          shape = input[:format] == 'bullets' ? 'a concise bulleted list' : 'a concise paragraph'
          lines = ["You are an expert summarizer. Produce #{shape} summary of the user's text."]
          lines << "Keep it to roughly #{input[:maxLength]} words max." if input[:maxLength].to_f.positive?
          lines << "Focus on: #{input[:focus]}" unless input[:focus].to_s.empty?
          lines << 'Return only the summary, with no preamble, labels, or commentary.'
          lines.join("\n")
        end
      end

      # Keep complete sentences, then try shorter candidates before reporting an overrun.
      class Capped
        def initialize(chat, input, sentences)
          @chat = chat
          @sentences = sentences.zero? ? 1 : sentences
          @cap = input[:maxWords]&.nonzero?
          @attempts = [1, input.fetch(:attempts, 3)].max
          @focus = input[:focus]
          @candidates = []
        end

        def summarize
          @attempts.times do |index|
            answer = @chat.complete(prompt, maxTokens: [2048, (@cap || 60) * 16].max)
            cleaned = Text.clean_summary(answer)
            kept = Text.first_sentences(cleaned, @sentences)
            @candidates << kept unless kept.empty?
            return result(kept, true, index + 1) if Text.meets_cap?(kept, @cap)

            @chat.retry_with(cleaned, correction(kept))
          end
          fallback
        end

        private

        def result(summary, within, attempts)
          { summary:, withinCap: within, attempts:, usage: @chat.usage }.compact
        end

        def fallback
          @candidates.each do |candidate|
            first = Text.first_sentences(candidate, 1)
            return result(first, true, @attempts) if Text.meets_cap?(first, @cap)
          end
          shortest = @candidates.min_by { |candidate| Text.count_words(candidate) }
          raise "The AI provider returned no usable summary after #{@attempts} attempts." unless shortest

          result(shortest, false, @attempts)
        end

        def shape = @sentences == 1 ? 'one sentence' : "at most #{@sentences} sentences"

        def prompt
          limit = " of about #{[5, (@cap * 0.7).round].max} words (never more than #{@cap})" if @cap
          lines = ["Summarize the user's text in #{shape}#{limit}, stating what the text does or says."]
          lines << "Focus on: #{@focus}" unless @focus.to_s.empty?
          lines << 'Reply with the summary only: no preamble, no label, no quotes, no markdown.'
          lines.join("\n")
        end

        def correction(kept)
          limit = " of at most #{@cap} words" if @cap
          return "Reply with the summary only, as #{shape}#{limit}." if kept.empty?

          "That is #{Text.count_words(kept)} words. Rewrite it as #{shape}#{limit}, " \
            'ending with a full stop. Reply with the summary only.'
        end
      end
    end
  end
end
