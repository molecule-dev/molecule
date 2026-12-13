# frozen_string_literal: true

module Molecule
  module Providers
    module Summaries
      # Preserve sentence boundaries while removing presentation markup.
      module Text
        STOP = %w[a an the and or but nor of to in on at by for with from into onto as than that which who
                  whose whom is are was were be been its their his her our your my each every this these
                  those so if then].freeze
        ENDING = /[.!?]["')\]”’]*\z/
        SPACE = /[[:space:]\uFEFF]+/

        module_function

        def count_words(text) = text.split(SPACE).count { |word| !word.empty? }

        def clean_summary(raw)
          text = raw.gsub(%r{<think(?:ing)?>.*?</think(?:ing)?>}im, '').gsub(SPACE, ' ').strip
          text.sub!(/\A(?:\*\*)?(?:tl;? ?dr|summary)(?:\*\*)? *[:–—-] */i, '')
          text.sub!(/\A(?:\*\*|__|["“'‘])+/, '')
          text.sub!(/(?:\*\*|__|["”'’])+\z/, '')
          markdown(text).strip
        end

        def markdown(text)
          text.gsub(/`([^`]*)`/, '\1').gsub(/\*\*([^*]+)\*\*/, '\1').gsub(/__([^_]+)__/, '\1')
              .gsub(/(\A|[ (])[*_]([^*_ ][^*_]*?)[*_](?=[ ).,;:!?]|\z)/, '\1\2')
              .gsub(/\[([^\]]+)\]\([^)]*\)/, '\1').delete('`')
        end

        def first_sentences(text, limit)
          parts = text.split(/[.!?]["')\]”’]*\K[[:space:]]+(?=["'(“‘]?[A-Z0-9])/)
          parts.take_while { |part| ENDING.match?(part) }.take(limit).join(' ')
        end

        def meets_cap?(text, cap = nil)
          return false unless ENDING.match?(text)
          return false if cap&.nonzero? && count_words(text) > cap

          last = text.sub(/[.!?"')\]”’]+\z/, '').split(SPACE, -1).last
          !last.to_s.empty? && !STOP.include?(last.downcase)
        end
      end
    end
  end
end
