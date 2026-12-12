# frozen_string_literal: true

module Molecule
  module Core
    module AiTools
      # Helper methods for string, template, comment, and regex frame transitions.
      module SourceMaskerFrames
        private

        def step_line
          @source[@idx] == "\n" ? @stack.pop : @out[@idx] = ' '
          @idx += 1
        end

        def step_block
          if @source[@idx] == '*' && @source[@idx + 1] == '/'
            blank(@idx, @idx + 2)
            @stack.pop
            return @idx += 2
          end
          @out[@idx] = ' ' unless @source[@idx] == "\n"
          @idx += 1
        end

        def step_string
          frame = @stack.last
          char = @source[@idx]
          return advance_escape(!frame[:keep]) if char == '\\'
          return close_delimited(!frame[:keep]) if char == frame[:quote]

          @out[@idx] = ' ' if !frame[:keep] && char != "\n"
          @idx += 1
        end

        def step_template
          char = @source[@idx]
          return advance_escape(true) if char == '\\'
          return close_delimited(true) if char == '`'
          return open_substitution if char == '$' && @source[@idx + 1] == '{'

          @out[@idx] = ' ' unless char == "\n"
          @idx += 1
        end

        def open_substitution
          blank(@idx, @idx + 2)
          @stack.push({ mode: :code, braces: 1 })
          @last_code = '{'
          @idx += 2
        end

        def step_regex
          frame = @stack.last
          char = @source[@idx]
          return advance_escape(true) if char == '\\'
          return close_regex if char == '/' && !frame[:in_class]

          update_regex_class(frame, char)
          @out[@idx] = ' ' unless char == "\n"
          @idx += 1
        end

        def update_regex_class(frame, char)
          frame[:in_class] = true if char == '['
          frame[:in_class] = false if char == ']'
        end

        def close_regex
          close_delimited(true)
          while @idx < @source.length && /[a-z]/i.match?(@source[@idx])
            @out[@idx] = ' '
            @idx += 1
          end
        end

        def advance_escape(should_blank)
          blank(@idx, @idx + 2) if should_blank
          @idx += 2
        end

        def close_delimited(should_blank)
          @out[@idx] = ' ' if should_blank
          @stack.pop
          @last_code = 'x'
          @idx += 1
        end
      end

      # Stateful character-level lexical masker for JavaScript/TypeScript source inspection.
      class SourceMasker
        include SourceMaskerFrames

        REGEX_AFTER = Set.new(['', '(', '[', '{', ',', ';', ':', '=', '!', '&', '|', '?', '+',
                               '-', '*', '%', '^', '~', '<', '>', '}']).freeze

        def initialize(source)
          @source = source
          @out = source.chars
          @stack = [{ mode: :code, braces: 0 }]
          @last_code = ''
          @last_word = ''
          @word = +''
          @idx = 0
        end

        def mask
          step_frame while @idx < @source.length
          @out.join
        end

        private

        def step_frame
          case @stack.last[:mode]
          when :code then step_code
          when :line then step_line
          when :block then step_block
          when :string then step_string
          when :template then step_template
          else step_regex
          end
        end

        def blank(from, to)
          (from...to).each { |pos| @out[pos] = ' ' if pos < @out.length && @out[pos] != "\n" }
        end

        def specifier_ahead?
          (@last_word == 'from' && @last_code == 'm') ||
            (@last_word == 'import' && @last_code == 't') ||
            (%w[require import].include?(@last_word) && @last_code == '(')
        end

        def step_code
          char = @source[@idx]
          nxt = @source[@idx + 1]
          return if open_slash?(char, nxt) || open_quote?(char) || handle_template_brace?(char)

          track_code_token(char)
          @idx += 1
        end

        def open_slash?(char, nxt)
          return false unless char == '/'
          return push_comment?(:line) if nxt == '/'
          return push_comment?(:block) if nxt == '*'

          REGEX_AFTER.include?(@last_code) ? push_single?(:regex, in_class: false) : false
        end

        def open_quote?(char)
          return push_string?(char) if ["'", '"'].include?(char)
          return push_single?(:template) if char == '`'

          false
        end

        def push_comment?(mode)
          @stack.push({ mode: })
          blank(@idx, @idx + 2)
          @idx += 2
          true
        end

        def push_string?(quote)
          keep = specifier_ahead?
          @stack.push({ mode: :string, quote:, keep: })
          @out[@idx] = ' ' unless keep
          @idx += 1
          true
        end

        def push_single?(mode, extra = {})
          @stack.push({ mode: }.merge(extra))
          @out[@idx] = ' '
          @idx += 1
          true
        end

        def handle_template_brace?(char)
          frame = @stack.last
          return false unless frame[:braces].positive?

          frame[:braces] += 1 if char == '{'
          char == '}' ? close_template_brace?(frame) : false
        end

        def close_template_brace?(frame)
          frame[:braces] -= 1
          return false unless frame[:braces].zero?

          @stack.pop
          @out[@idx] = ' '
          @idx += 1
          true
        end

        def track_code_token(char)
          if /[\w$]/.match?(char)
            @word << char
          elsif !@word.empty?
            @last_word = @word.dup
            @word.clear
          end
          @last_code = char unless /\s/.match?(char)
        end
      end

      # Shared lexical masking for source inspection without executing a module.
      module SourceCode
        module_function

        def code_with_module_specifiers(source)
          SourceMasker.new(source).mask
        end
      end
    end
  end
end
