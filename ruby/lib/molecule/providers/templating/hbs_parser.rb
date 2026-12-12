# frozen_string_literal: true

require 'strscan'

module Molecule
  module Providers
    module Templating
      # Expression parser for Handlebars paths, literals, hashes, and subexpressions.
      class HbsExprParser
        Literal = Struct.new(:value)
        Path = Struct.new(:raw, :parts, :depth, :data)
        SubExpr = Struct.new(:head, :args, :kwargs)

        def self.parse_call(src)
          new(src).parse_call_body
        end

        def initialize(src)
          @scanner = StringScanner.new(src.strip)
        end

        def parse_call_body
          items = []
          hash = {}
          params = nil
          until @scanner.eos?
            @scanner.skip(/\s+/)
            break if @scanner.eos?
            break if (params = try_block_params)

            parse_item(items, hash)
          end
          { head: items.first, args: items[1..] || [], hash:, block_params: params }
        end

        private

        def try_block_params
          return nil unless @scanner.scan(/as\s+\|([^|]+)\|/)

          @scanner[1].strip.split(/\s+/)
        end

        def parse_item(items, hash)
          if @scanner.check(/([A-Za-z0-9_$-]+)=/)
            key = @scanner.scan(/[A-Za-z0-9_$-]+/)
            @scanner.scan('=')
            hash[key] = parse_expr
          else
            items << parse_expr
          end
        end

        def parse_expr
          @scanner.skip(/\s+/)
          return parse_subexpr if @scanner.scan('(')
          return parse_quoted('"') if @scanner.scan('"')
          return parse_quoted("'") if @scanner.scan("'")

          parse_word
        end

        def parse_subexpr
          body = collect_balanced_parens
          parsed = self.class.parse_call(body)
          SubExpr.new(parsed[:head], parsed[:args], parsed[:hash])
        end

        def collect_balanced_parens
          depth = 1
          out = +''
          while !@scanner.eos? && depth.positive?
            char = @scanner.getch
            depth += 1 if char == '('
            depth -= 1 if char == ')'
            out << char if depth.positive?
          end
          out
        end

        def parse_quoted(quote)
          out = +''
          until @scanner.eos?
            char = @scanner.getch
            break if char == quote

            out << (char == '\\' && !@scanner.eos? ? @scanner.getch : char)
          end
          Literal.new(out)
        end

        def parse_word
          raw = @scanner.scan(/[^\s()="']+/)
          return Literal.new(nil) unless raw

          coerce_word(raw)
        end

        def coerce_word(raw)
          return Literal.new(true) if raw == 'true'
          return Literal.new(false) if raw == 'false'
          return Literal.new(nil) if %w[null undefined].include?(raw)
          return Literal.new(raw.to_i) if raw.match?(/\A-?\d+\z/)
          return Literal.new(raw.to_f) if raw.match?(/\A-?\d+\.\d+\z/)

          parse_path(raw)
        end

        def parse_path(raw)
          data = raw.start_with?('@')
          clean = data ? raw[1..] : raw
          depth = 0
          while clean.start_with?('../')
            depth += 1
            clean = clean[3..]
          end
          clean = clean[2..] if clean.start_with?('./')
          parts = split_segments(clean)
          Path.new(raw, parts, depth, data)
        end

        def split_segments(clean)
          return [] if ['.', 'this', ''].include?(clean)

          clean.scan(%r{\[([^\]]+)\]|([^./]+)}).map { |bracket, plain| bracket || plain }.compact
        end
      end

      # Tokenizes Handlebars template strings and applies tilde whitespace trimming.
      module HbsTokenizer
        module_function

        def tokenize(src)
          scanner = StringScanner.new(src)
          tokens = []
          tokens << scan_next_token(scanner) until scanner.eos?
          tokens.compact
        end

        def scan_next_token(scanner)
          return { type: :text, text: scanner.scan('\\{{').sub('\\', '') } if scanner.check(/\\\{\{/)
          return scan_comment(scanner) if scanner.check(/\{\{~?!--/) || scanner.check(/\{\{~?!/)
          return scan_triple(scanner) if scanner.check(/\{\{\{/)
          return scan_mustache(scanner) if scanner.check(/\{\{/)

          { type: :text, text: scanner.scan(/(?:(?!\\?\{\{).)+/m) }
        end

        def scan_comment(scanner)
          strip_l = scanner.scan(/\{\{(~?)!--/)
          if strip_l
            raw = scanner.scan_until(/--(~?)\}\}/) || ''
            return { type: :comment, strip_l: strip_l.include?('~'), strip_r: raw.end_with?('~}}') }
          end
          open_tok = scanner.scan(/\{\{(~?)!/)
          raw = scanner.scan_until(/(~?)\}\}/) || ''
          { type: :comment, strip_l: open_tok.include?('~'), strip_r: raw.end_with?('~}}') }
        end

        def scan_triple(scanner)
          open_tok = scanner.scan(/\{\{\{(~?)/)
          raw = scanner.scan_until(/(~?)\}\}\}/)
          raise SyntaxError, 'Unclosed triple-stash mustache' unless raw

          strip_r = raw.end_with?('~}}}')
          inner = raw.sub(/~?\}\}\}\z/, '').strip
          { type: :tag, inner:, escaped: false, strip_l: open_tok.include?('~'), strip_r: }
        end

        def scan_mustache(scanner)
          open_tok = scanner.scan(/\{\{(~?)/)
          raw = scanner.scan_until(/(~?)\}\}/)
          raise SyntaxError, 'Unclosed mustache expression' unless raw

          strip_r = raw.end_with?('~}}')
          inner = raw.sub(/~?\}\}\z/, '').strip
          { type: :tag, inner:, escaped: true, strip_l: open_tok.include?('~'), strip_r: }
        end

        def apply_whitespace_control(tokens)
          tokens.each_with_index do |tok, idx|
            next if tok[:type] == :text

            trim_left(tokens[idx - 1]) if tok[:strip_l] && idx.positive?
            trim_right(tokens[idx + 1]) if tok[:strip_r] && idx + 1 < tokens.length
          end
        end

        def trim_left(prev)
          prev[:text] = prev[:text].sub(/[ \t\r\n]+\z/, '') if prev[:type] == :text
        end

        def trim_right(nxt)
          nxt[:text] = nxt[:text].sub(/\A[ \t\r\n]+/, '') if nxt[:type] == :text
        end
      end

      # Block-tree parser for tokenized Handlebars templates.
      class HbsParser
        TextNode = Struct.new(:text)
        MustacheNode = Struct.new(:expr, :escaped)
        BlockNode = Struct.new(:name, :call, :inverted, :body, :inverse, :partial_block)
        PartialNode = Struct.new(:call)

        def self.parse(source)
          tokens = HbsTokenizer.tokenize(source.to_s)
          HbsTokenizer.apply_whitespace_control(tokens)
          nodes, idx = parse_nodes(tokens, 0, nil)
          raise SyntaxError, "Unexpected closing tag at token #{idx}" if idx < tokens.length

          nodes
        end

        def self.parse_nodes(tokens, idx, stop_name)
          nodes = []
          while idx < tokens.length
            tok = tokens[idx]
            return [nodes, idx] if stop_token?(tok, stop_name)

            node, idx = consume_token(tokens, idx)
            nodes << node if node
          end
          raise SyntaxError, "Unclosed block: #{stop_name}" if stop_name

          [nodes, idx]
        end

        def self.stop_token?(tok, stop_name)
          return false unless stop_name && tok[:type] == :tag

          inner = tok[:inner]
          inner == 'else' || inner == '^' || inner.start_with?('else ', '/')
        end

        def self.consume_token(tokens, idx)
          tok = tokens[idx]
          return [TextNode.new(tok[:text]), idx + 1] if tok[:type] == :text
          return [nil, idx + 1] if tok[:type] == :comment

          parse_tag_token(tokens, idx, tok)
        end

        def self.parse_tag_token(tokens, idx, tok)
          inner = tok[:inner]
          return parse_block(tokens, idx, inner, false) if inner.start_with?('#')
          return parse_block(tokens, idx, inner, true) if inner.start_with?('^')

          [parse_inline_tag(inner, tok[:escaped]), idx + 1]
        end

        def self.parse_inline_tag(inner, escaped)
          return PartialNode.new(HbsExprParser.parse_call(inner[1..])) if inner.start_with?('>')
          return MustacheNode.new(HbsExprParser.parse_call(inner[1..]), false) if inner.start_with?('&')
          raise SyntaxError, "Unexpected closing tag: {{#{inner}}}" if inner.start_with?('/')

          MustacheNode.new(HbsExprParser.parse_call(inner), escaped)
        end

        def self.parse_block(tokens, idx, inner, inverted)
          partial_block = inner.start_with?('#>')
          call = HbsExprParser.parse_call(partial_block ? inner[2..] : inner[1..])
          name = call_name(call)
          body, next_idx = parse_nodes(tokens, idx + 1, name)
          inverse, after_idx = parse_block_tail(tokens, next_idx, name)
          [BlockNode.new(name, call, inverted, body, inverse, partial_block), after_idx]
        end

        def self.call_name(call)
          head = call[:head]
          head.is_a?(HbsExprParser::Path) ? head.raw : head&.value.to_s
        end

        def self.parse_block_tail(tokens, idx, name)
          tok = tokens[idx]
          raise SyntaxError, "Unclosed block: #{name}" unless tok

          inner = tok[:inner]
          return [[], idx + 1] if closing_match?(inner, name)
          return parse_else_if(tokens, idx, inner, name) if inner.start_with?('else ')

          inverse, after = parse_nodes(tokens, idx + 1, name)
          raise SyntaxError, "Mismatched closing tag for #{name}" unless closing_match?(tokens[after]&.[](:inner), name)

          [inverse, after + 1]
        end

        def self.parse_else_if(tokens, idx, inner, outer_name)
          call = HbsExprParser.parse_call(inner[5..])
          sub_body, next_idx = parse_nodes(tokens, idx + 1, outer_name)
          sub_inv, after_idx = parse_block_tail(tokens, next_idx, outer_name)
          [[BlockNode.new(call_name(call), call, false, sub_body, sub_inv, false)], after_idx]
        end

        def self.closing_match?(inner, name)
          return false unless inner&.start_with?('/')

          closing = inner[1..].strip
          return true if closing == name

          raise SyntaxError, "#{name} doesn't match #{closing}"
        end
      end
    end
  end
end
