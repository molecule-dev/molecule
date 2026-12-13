# frozen_string_literal: true

require 'nokogiri'
require 'uri'
require_relative 'markdown'

module Molecule
  module Providers
    module WebContent
      WEB_CONTENT_LIMITS = {
        maxContentChars: 500_000,
        maxLinks: 200,
        maxLinkTextChars: 200,
        maxHtmlChars: 2_000_000
      }.freeze

      # DOM readability scoring heuristics for locating the primary article container.
      module ArticleScorer
        UNLIKELY = Regexp.new(
          'banner|breadcrumbs|combx|comment|community|cover-wrap|disqus|extra|footer|gdpr|header|legends|' \
          'menu|related|remark|replies|rss|shoutbox|sidebar|skyscraper|social|sponsor|supplemental|ad-break|' \
          'agegate|pagination|pager|popup|yom-remote', Regexp::IGNORECASE
        )
        OK_MAYBE = /and|article|body|column|content|main|shadow/i
        POSITIVE = /article|body|content|entry|hentry|h-entry|main|page|pagination|post|text|blog|story/i
        NEGATIVE = Regexp.new(
          '-ad-|hidden|^hid$|hid$|hid|^hid |banner|combx|comment|com-|contact|footer|gdpr|masthead|media|' \
          'meta|outbrain|promo|related|scroll|share|shoutbox|sidebar|skyscraper|sponsor|shopping|tags|widget',
          Regexp::IGNORECASE
        )
        TAG_WEIGHTS = {
          'article' => 10, 'div' => 5, 'pre' => 3, 'td' => 3, 'blockquote' => 3,
          'address' => -3, 'ol' => -3, 'ul' => -3, 'dl' => -3, 'dd' => -3, 'dt' => -3,
          'li' => -3, 'form' => -3, 'h1' => -5, 'h2' => -5, 'h3' => -5, 'h4' => -5,
          'h5' => -5, 'h6' => -5, 'th' => -5
        }.freeze

        module_function

        def find_best_candidate(doc)
          explicit = doc.at_css('article, main')
          return explicit if explicit && Extractor.squeeze(explicit.text).length >= 25

          prune_unlikely(doc)
          best, score = score_paragraphs(doc).max_by { |_node, val| val }
          best && score >= 5 && Extractor.squeeze(best.text).length >= 25 ? best : nil
        end

        def prune_unlikely(doc)
          doc.css('nav, footer, aside, header, form').remove
          doc.css('*').each do |node|
            next unless node.parent && !%w[html body article main].include?(node.name)

            match_str = "#{node['class']} #{node['id']}"
            node.remove if match_str.match?(UNLIKELY) && !match_str.match?(OK_MAYBE)
          end
        end

        def score_paragraphs(doc)
          scores = Hash.new { |hash, key| hash[key] = initial_score(key) }
          doc.css('p, pre, td').each { |para| add_para_score(scores, para) }
          scores.each_with_object({}) { |(node, val), out| out[node] = val * (1.0 - link_density(node)) }
        end

        def add_para_score(scores, para)
          text = Extractor.squeeze(para.text)
          parent = para.parent
          return if text.length < 25 || !parent

          pts = paragraph_points(text)
          scores[parent] += pts
          scores[parent.parent] += pts / 2.0 if parent.parent
        end

        def paragraph_points(text)
          1.0 + text.count(',') + [text.length / 100.0, 3.0].min
        end

        def initial_score(node)
          base = TAG_WEIGHTS.fetch(node.name, 0).to_f
          cls = "#{node['class']} #{node['id']}"
          base += 25.0 if cls.match?(POSITIVE)
          base -= 25.0 if cls.match?(NEGATIVE)
          base
        end

        def link_density(node)
          total = Extractor.squeeze(node.text).length
          return 0.0 if total.zero?

          node.css('a').sum { |anchor| Extractor.squeeze(anchor.text).length }.to_f / total
        end
      end

      # Mozilla Readability style DOM article extractor backed by Nokogiri.
      module Extractor
        module_function

        def squeeze(text) = text.to_s.gsub(/[ \t\r\n\f]+/, ' ').strip

        def extract_readable(html, options = {})
          opts = (options || {}).transform_keys(&:to_sym)
          format = opts[:format].to_s == 'text' ? 'text' : 'markdown'
          max_chars = opts.fetch(:maxContentChars, WEB_CONTENT_LIMITS[:maxContentChars])
          base_url = non_empty(opts[:baseUrl])
          doc = Nokogiri::HTML(html.to_s)
          assemble_extracted(doc, base_url, format, opts[:includeLinks] == true, max_chars)
        end

        def assemble_extracted(doc, base_url, format, include_links, max_chars)
          desc = extract_description(doc)
          links = include_links ? collect_links(doc, base_url) : nil
          article = parse_article(doc.dup, base_url)
          title = extract_title(doc, article)
          content = render_article_content(doc, article, format)
          build_output(title, desc, content, [format, links, max_chars])
        end

        def build_output(title, desc, content, opts)
          format, links, max_chars = opts
          truncated = content.length > max_chars
          out = { content: truncated ? content[0, max_chars] : content, format:, truncated: }
          out[:title] = title if title
          out[:description] = desc if desc
          out[:links] = links if links
          out
        end

        def extract_description(doc)
          el = doc.at_css('meta[name="description"][content], meta[property="og:description"][content]')
          non_empty(el&.[]('content')&.strip)
        end

        def extract_title(doc, article)
          non_empty(article[:title]) || non_empty(doc.at_css('title')&.text&.strip)
        end

        def render_article_content(doc, article, format)
          art_html = article[:html].to_s.strip
          if art_html.empty?
            body = doc.at_css('body')
            body ? squeeze(strip_non_content(body.dup).text) : squeeze(doc.text)
          else
            format == 'markdown' ? MarkdownConverter.convert(art_html) : squeeze(article[:text])
          end
        end

        def collect_links(doc, base_url)
          base = base_url || 'about:blank'
          seen = {}
          doc.css('a[href]').each_with_object([]) do |anchor, links|
            break links if links.length >= WEB_CONTENT_LIMITS[:maxLinks]

            append_link(links, seen, anchor, base)
          end
        end

        def append_link(links, seen, anchor, base)
          url = resolve_http_href(anchor['href'], base)
          return unless url && !seen.key?(url)

          seen[url] = true
          links << { url:, text: squeeze(anchor.text)[0, WEB_CONTENT_LIMITS[:maxLinkTextChars]] }
        end

        def resolve_http_href(raw, base)
          return nil if raw.nil? || raw.empty?

          uri = URI.join(base, raw.strip)
          %w[http https].include?(uri.scheme) ? uri.to_s : nil
        rescue URI::Error
          nil
        end

        def parse_article(doc, base_url)
          strip_non_content(doc)
          resolve_relative_urls(doc, base_url) if base_url
          article_el = ArticleScorer.find_best_candidate(doc)
          return { html: '', text: '', title: nil } unless article_el

          { html: article_el.inner_html, text: article_el.text, title: doc.at_css('h1')&.text&.strip }
        end

        def strip_non_content(root)
          root.css('script, style, noscript, iframe, svg, template').remove
          root
        end

        def resolve_relative_urls(doc, base_url)
          doc.css('a[href]').each { |anchor| rewrite_attr(anchor, 'href', base_url) }
          doc.css('img[src]').each { |img| rewrite_attr(img, 'src', base_url) }
        end

        def rewrite_attr(element, attr, base_url)
          resolved = resolve_http_href(element[attr], base_url)
          element[attr] = resolved if resolved
        end

        def non_empty(str) = str.is_a?(String) && !str.empty? ? str : nil
      end
    end
  end
end
