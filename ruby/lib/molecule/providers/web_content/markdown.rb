# frozen_string_literal: true

require 'nokogiri'

module Molecule
  module Providers
    module WebContent
      # Turndown + GFM style HTML-to-Markdown converter backed by Nokogiri.
      module MarkdownConverter
        HEADINGS = { 'h1' => '#', 'h2' => '##', 'h3' => '###', 'h4' => '####', 'h5' => '#####',
                     'h6' => '######' }.freeze
        INLINE_WRAPS = { 'strong' => '**', 'b' => '**', 'em' => '_', 'i' => '_',
                         'del' => '~~', 's' => '~~', 'strike' => '~~' }.freeze

        module_function

        def convert(html)
          frag = Nokogiri::HTML::DocumentFragment.parse(html.to_s)
          render_children(frag, 0).gsub(/\n{3,}/, "\n\n").strip
        end

        def render_children(node, depth)
          node.children.map { |child| render_node(child, depth) }.join
        end

        def render_node(node, depth)
          return node.text.gsub(/[ \t\r\n\f]+/, ' ') if node.text?
          return '' unless node.element?

          render_element(node, depth)
        end

        def render_element(node, depth)
          tag = node.name.downcase
          return '' if %w[script style noscript].include?(tag)
          return render_heading(tag, node, depth) if HEADINGS.key?(tag)
          return inline_wrap(INLINE_WRAPS[tag], render_children(node, depth)) if INLINE_WRAPS.key?(tag)

          render_body_tag(tag, node, depth)
        end

        def render_heading(tag, node, depth)
          text = render_children(node, depth).strip
          text.empty? ? '' : "\n\n#{HEADINGS[tag]} #{text}\n\n"
        end

        def render_body_tag(tag, node, depth)
          case tag
          when 'p', 'div', 'section', 'article' then block_wrap(render_children(node, depth))
          when 'br' then "  \n"
          when 'hr' then "\n\n---\n\n"
          when 'code' then render_code(node)
          when 'pre' then render_pre(node)
          else render_rich_tag(tag, node, depth)
          end
        end

        def render_rich_tag(tag, node, depth)
          case tag
          when 'a' then render_link(node, depth)
          when 'img' then "![#{node['alt']}](#{node['src']})"
          when 'blockquote' then render_blockquote(node, depth)
          when 'ul', 'ol' then render_list(node, tag == 'ol', depth)
          when 'table' then render_table(node, depth)
          else render_children(node, depth)
          end
        end

        def block_wrap(text) = text.strip.empty? ? '' : "\n\n#{text.strip}\n\n"
        def inline_wrap(delim, text) = text.strip.empty? ? '' : "#{delim}#{text.strip}#{delim}"
        def render_code(node) = node.parent&.name&.downcase == 'pre' ? node.text : "`#{node.text}`"

        def render_pre(node)
          code_el = node.at_css('code')
          lang = code_el&.[]('class').to_s[/language-([a-z0-9_-]+)/i, 1].to_s
          content = (code_el ? code_el.text : node.text).sub(/\A\n/, '').sub(/\n\z/, '')
          "\n\n```#{lang}\n#{content}\n```\n\n"
        end

        def render_link(node, depth)
          text = render_children(node, depth).strip
          href = node['href'].to_s.strip
          return text if href.empty?

          "[#{text.empty? ? href : text}](#{href})"
        end

        def render_blockquote(node, depth)
          lines = render_children(node, depth).strip.split("\n").map { |line| "> #{line}" }.join("\n")
          "\n\n#{lines}\n\n"
        end

        def render_list(node, ordered, depth)
          indent = '  ' * depth
          items = node.xpath('./li').each_with_index.map do |item, idx|
            "#{indent}#{ordered ? "#{idx + 1}. " : '- '}#{render_children(item, depth + 1).strip}"
          end
          "\n\n#{items.join("\n")}\n\n"
        end

        def render_table(node, depth)
          rows = node.css('tr').map { |tr| tr.css('th,td').map { |cell| render_children(cell, depth).strip } }
          width = rows.map(&:length).max || 0
          return '' if rows.empty? || width.zero?

          format_gfm_table(rows, width)
        end

        def format_gfm_table(rows, width)
          header = "| #{pad_row(rows.first, width).join(' | ')} |"
          sep = "| #{Array.new(width, '---').join(' | ')} |"
          body = rows[1..].map { |row| "| #{pad_row(row, width).join(' | ')} |" }
          "\n\n#{[header, sep, *body].join("\n")}\n\n"
        end

        def pad_row(row, width) = row + Array.new([0, width - row.length].max, '')
      end
    end
  end
end
