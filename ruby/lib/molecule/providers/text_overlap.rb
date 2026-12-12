# frozen_string_literal: true

module Molecule
  module Providers
    # Compare paragraph trigrams with recorded turns, discounting the user's own wording.
    class TextOverlap
      Source = Data.define(:session, :turn)
      SIZE = 3

      def self.words(text)
        plain = text.unicode_normalize(:nfkc).gsub(/!?\[([^\]]*)\]\([^)]*\)/, '\1').gsub(%r{https?://\S+}, ' ')
        plain.downcase.scan(/[\p{L}\p{N}]+/)
      end

      def self.shingles(words, size = SIZE)
        words.each_cons(size).map { |phrase| phrase.join(' ') }
      end

      def attribute(input)
        index = Index.new(input.fetch(:sessions))
        threshold = input.dig(:options, :minAiShare) || 0.5
        paragraphs = input.fetch(:paragraphs).each_with_index.map do |text, position|
          index.paragraph(position, self.class.words(text), threshold)
        end
        summarize(paragraphs)
      end

      private

      def summarize(paragraphs)
        total = paragraphs.sum { |item| item[:words] }
        ai = paragraphs.sum { |item| item[:origin] == 'ai' ? item[:words] : 0 }
        prompts = paragraphs.filter_map { |item| item[:prompt] }.reject(&:empty?).uniq
        { paragraphs: paragraphs, words: total, aiWords: ai, aiShare: total.zero? ? 0 : ai.fdiv(total),
          prompts: prompts }
      end

      # A separate index per document allows the same provider to serve simultaneous requests.
      class Index
        def initialize(sessions)
          @sessions = sessions
          @user = Set.new
          @assistant = {}
          @prompts = []
          @texts = []
          sessions.each_with_index do |session, i|
            session.fetch(:turns).each_with_index { |turn, j| register(turn, Source.new(i, j)) }
          end
        end

        def paragraph(position, words, threshold)
          votes = Hash.new(0)
          count = words.length < SIZE ? phrase(words, votes) : overlaps(words, votes)
          item = { index: position, origin: 'human', words: words.length, aiWords: count }
          return item if votes.empty? || count.fdiv(words.length) < threshold

          source = votes.max_by { |key, n| [n, key.session, key.turn] }.first
          item.merge(details(source))
        end

        private

        def register(turn, source)
          texts = [turn.fetch(:text)]
          texts.concat(turn.fetch(:files, []).map { |file| file.fetch(:text) }) if turn[:role] == 'assistant'
          texts.each do |text|
            words = TextOverlap.words(text)
            next if words.empty?

            add(words, turn[:role] == 'user' ? nil : source)
          end
        end

        def add(words, source)
          phrase = " #{words.join(' ')} "
          shingles = TextOverlap.shingles(words)
          if source
            @texts << [phrase, source]
            shingles.each { |key| (@assistant[key] ||= Set.new) << source }
          else
            @prompts << phrase
            @user.merge(shingles)
          end
        end

        def phrase(words, votes)
          return 0 if words.empty?

          needle = " #{words.join(' ')} "
          return 0 if @prompts.any? { |text| text.include?(needle) }

          @texts.each { |text, source| votes[source] += 1 if text.include?(needle) }
          votes.empty? ? 0 : words.length
        end

        def overlaps(words, votes)
          user = Set.new
          ai = Set.new
          TextOverlap.shingles(words).each_with_index do |key, i|
            range = i...(i + SIZE)
            user.merge(range) if @user.include?(key)
            next unless @assistant.key?(key)

            ai.merge(range)
            @assistant[key].each { |source| votes[source] += 1 }
          end
          (ai - user).length
        end

        def details(source)
          session = @sessions.fetch(source.session)
          turns = session.fetch(:turns)
          turn = turns.fetch(source.turn)
          prompt = turns.take(source.turn).reverse_each.find { |item| item[:role] == 'user' }
          { origin: 'ai', prompt: prompt&.fetch(:text), model: turn[:model] || session[:model],
            source: source.to_h }.compact
        end
      end
    end
  end
end
