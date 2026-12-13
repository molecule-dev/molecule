# frozen_string_literal: true

require_relative 'writer'

module Molecule
  module Providers
    module Pdf
      # Simple HTML-to-AST parser and template interpolator matching @molecule/api-pdf-pdfkit.
      module HtmlParser
        PAGE_SIZES = {
          'A3' => [841.89, 1190.55], 'A4' => [595.28, 841.89], 'A5' => [419.53, 595.28],
          'Letter' => [612.0, 792.0], 'Legal' => [612.0, 1008.0], 'Tabloid' => [792.0, 1224.0]
        }.freeze
        HEADING_SIZES = { 'h1' => 28, 'h2' => 24, 'h3' => 20, 'h4' => 16, 'h5' => 14, 'h6' => 12 }.freeze
        ENTITIES = { '&amp;' => '&', '&lt;' => '<', '&gt;' => '>', '&quot;' => '"',
                     '&#39;' => "'", '&nbsp;' => ' ' }.freeze
        ESCAPE_MAP = { '&' => '&amp;', '<' => '&lt;', '>' => '&gt;', '"' => '&quot;', "'" => '&#39;' }.freeze
        UNIT_SCALE = { 'cm' => 28.3465, 'mm' => 2.83465, 'in' => 72.0, 'px' => 0.75, 'pt' => 1.0 }.freeze

        Node = Struct.new(:tag, :text, :children)

        module_function

        def parse_units(value)
          match = value.to_s.match(/\A([\d.]+)\s*(cm|mm|in|px|pt)?\z/)
          return 0.0 unless match

          match[1].to_f * UNIT_SCALE.fetch(match[2] || 'pt', 1.0)
        end

        def decode_entities(text)
          text.gsub(/&(?:amp|lt|gt|quot|#39|nbsp);/) { |ent| ENTITIES[ent] }
        end

        def escape_html(text)
          text.to_s.gsub(/[&<>"']/) { |ch| ESCAPE_MAP[ch] }
        end

        def interpolate_template(template, data, open_delim = '{{', close_delim = '}}')
          pattern = /#{Regexp.escape(open_delim)}\s*(\w+(?:\.\w+)*)\s*#{Regexp.escape(close_delim)}/
          template.gsub(pattern) do
            val = dig_path(data, Regexp.last_match(1).split('.'))
            val.nil? ? '' : escape_html(val.to_s)
          end
        end

        def dig_path(data, parts)
          parts.reduce(data) do |cur, key|
            return nil unless cur.is_a?(Hash)

            cur.key?(key) ? cur[key] : cur[key.to_sym]
          end
        end

        def parse_html(html)
          ParserState.new(html.to_s).parse
        end

        def font_variant(base, bold, italic)
          return base unless %w[Helvetica Times-Roman Courier].include?(base)

          suffix = variant_suffix(base == 'Times-Roman', bold, italic)
          return base if suffix.empty?

          "#{base.sub('-Roman', '')}-#{suffix}"
        end

        def variant_suffix(times, bold, italic)
          return times ? 'BoldItalic' : 'BoldOblique' if bold && italic
          return 'Bold' if bold
          return times ? 'Italic' : 'Oblique' if italic

          ''
        end

        def extract_text(node)
          return node.text.to_s if node.tag == 'text'
          return "\n" if node.tag == 'br'

          node.children.map { |child| extract_text(child) }.join
        end
      end

      # Stateful HTML tag scanner producing an HtmlParser::Node tree.
      class ParserState
        SELF_CLOSING = %w[br hr img].freeze

        def initialize(html)
          @remaining = html
          @nodes = []
          @stack = []
        end

        def parse
          step until @remaining.empty?
          @nodes
        end

        private

        def step
          tag_start = @remaining.index('<')
          return consume_trailing_text unless tag_start

          push_text(@remaining[0, tag_start]) if tag_start.positive?
          tag_end = @remaining.index('>', tag_start)
          return @remaining = '' unless tag_end

          process_tag(@remaining[(tag_start + 1)...tag_end].strip)
          @remaining = @remaining[(tag_end + 1)..] || ''
        end

        def consume_trailing_text
          text = HtmlParser.decode_entities(@remaining.strip)
          append_node(HtmlParser::Node.new('text', text, [])) unless text.empty?
          @remaining = ''
        end

        def push_text(raw)
          text = HtmlParser.decode_entities(raw)
          append_node(HtmlParser::Node.new('text', text, [])) unless text.strip.empty?
        end

        def process_tag(content)
          return close_tag(content[1..].strip.downcase) if content.start_with?('/')

          match = content.match(/\A(\w+)/)
          return unless match

          open_tag(match[1].downcase, content.end_with?('/'))
        end

        def close_tag(name)
          idx = @stack.rindex { |node| node.tag == name }
          idx ? @stack.slice!(idx..) : @stack.pop
        end

        def open_tag(name, explicit_close)
          node = HtmlParser::Node.new(name, nil, [])
          append_node(node)
          @stack << node unless explicit_close || SELF_CLOSING.include?(name)
        end

        def append_node(node)
          (@stack.empty? ? @nodes : @stack.last.children) << node
        end
      end

      # Resolves page box and margin geometry from PDFOptions hashes.
      module PageGeometry
        module_function

        def resolve(raw_opts)
          opts = (raw_opts || {}).transform_keys(&:to_sym)
          size = HtmlParser::PAGE_SIZES.fetch(opts[:format] || 'A4', HtmlParser::PAGE_SIZES['A4'])
          w, h = dimensions(opts, size)
          [[0.0, 0.0, w, h], margins(opts[:margin])]
        end

        def dimensions(opts, size)
          if opts[:width] && opts[:height]
            return [HtmlParser.parse_units(opts[:width]), HtmlParser.parse_units(opts[:height])]
          end

          opts[:landscape] ? [size[1], size[0]] : size
        end

        def margins(raw_margins)
          margin_map = (raw_margins || {}).transform_keys(&:to_sym)
          %i[top bottom left right].to_h do |side|
            [side, margin_map[side] ? HtmlParser.parse_units(margin_map[side]) : 72.0]
          end
        end
      end

      # Lays out HtmlParser nodes onto PDF pages and emits content streams.
      class HtmlLayout
        def initialize(config, options)
          @default_font = config[:defaultFont] || 'Helvetica'
          @default_size = (config[:defaultFontSize] || 12).to_f
          @line_height = (config[:lineHeight] || 1.2).to_f
          @box, @margins = PageGeometry.resolve(options)
          @pages = []
          start_page
          @state = { bold: false, italic: false, depth: 0, counter: 0, ordered: false }
        end

        def render(html)
          render_nodes(HtmlParser.parse_html(html))
          now = Time.now.utc.strftime('D:%Y%m%d%H%M%SZ')
          specs = @pages.map { |lines| { media_box: @box, content: lines.join("\n") } }
          Manipulator.build_document(specs, info: { Creator: 'PDFKit', Producer: 'PDFKit',
                                                    CreationDate: now, ModDate: now })
        end

        private

        def start_page
          @pages << []
          @cursor_y = @box[3] - @margins[:top]
        end

        def render_nodes(nodes)
          nodes.each { |node| render_node(node) }
        end

        def render_node(node)
          return emit_text_node(node.text.to_s) if node.tag == 'text'
          return advance_y(@default_size * 0.5) if node.tag == 'br'
          return emit_hr if node.tag == 'hr'
          return emit_heading(node) if HtmlParser::HEADING_SIZES.key?(node.tag)

          render_container(node)
        end

        def render_container(node)
          case node.tag
          when 'p' then render_paragraph(node)
          when 'b', 'strong' then with_state(:bold, true) { render_nodes(node.children) }
          when 'i', 'em' then with_state(:italic, true) { render_nodes(node.children) }
          when 'ul', 'ol' then render_list(node)
          when 'li' then emit_list_item(node)
          else render_nodes(node.children)
          end
        end

        def render_paragraph(node)
          advance_y(@default_size * 0.3)
          render_nodes(node.children)
          advance_y(@default_size * 0.3)
        end

        def with_state(key, val)
          prev = @state[key]
          @state[key] = val
          yield
        ensure
          @state[key] = prev
        end

        def render_list(node)
          saved = @state.slice(:ordered, :counter, :depth)
          @state.merge!(ordered: node.tag == 'ol', counter: 0, depth: saved[:depth] + 1)
          render_nodes(node.children)
        ensure
          @state.merge!(saved)
        end

        def emit_heading(node)
          size = HtmlParser::HEADING_SIZES[node.tag].to_f
          advance_y(@default_size * 0.3)
          font = HtmlParser.font_variant(@default_font, true, false)
          emit_text_line(HtmlParser.extract_text(node), font:, size:, left: @margins[:left])
          advance_y(@default_size * 0.3)
        end

        def emit_list_item(node)
          @state[:counter] += 1
          bullet = @state[:ordered] ? "#{@state[:counter]}. " : '* '
          font = HtmlParser.font_variant(@default_font, @state[:bold], @state[:italic])
          left = @margins[:left] + (@state[:depth] * 20.0)
          emit_text_line(bullet + HtmlParser.extract_text(node), font:, size: @default_size, left:)
        end

        def emit_text_node(text)
          font = HtmlParser.font_variant(@default_font, @state[:bold], @state[:italic])
          emit_text_line(text, font:, size: @default_size, left: @margins[:left])
        end

        def emit_hr
          y = Manipulator.format_num(@cursor_y)
          x1 = Manipulator.format_num(@margins[:left])
          x2 = Manipulator.format_num(@box[2] - @margins[:right])
          @pages.last << "#{x1} #{y} m #{x2} #{y} l S"
          advance_y(@default_size * 0.5)
        end

        def emit_text_line(text, font:, size:, left:)
          alias_name = STANDARD_FONTS.fetch(font, 'F1')
          text.split("\n", -1).each do |segment|
            advance_y(size * @line_height)
            @pages.last << "BT /#{alias_name} #{Manipulator.format_num(size)} Tf " \
                           "1 0 0 1 #{Manipulator.format_num(left)} #{Manipulator.format_num(@cursor_y)} Tm " \
                           "(#{Codec.escape_literal(segment)}) Tj ET"
          end
        end

        def advance_y(delta)
          @cursor_y -= delta
          return unless @cursor_y < @margins[:bottom]

          start_page
          @cursor_y -= delta
        end
      end
    end
  end
end
