# frozen_string_literal: true

require 'time'

module Molecule
  module Providers
    # Common XML primitives shared by sitemaps and feeds.
    module Xml
      ENTITIES = { '&' => '&amp;', '<' => '&lt;', '>' => '&gt;', '"' => '&quot;', "'" => '&apos;' }.freeze
      DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>'

      def escape_xml(value) = value.to_s.gsub(/[&<>"']/, ENTITIES)

      def attributes(values)
        values.map { |key, value| %(#{key}="#{escape_xml(value)}") }.join(' ')
      end

      def xml_element(name, value, attrs = nil)
        return '' if value.to_s.empty?

        "<#{name}#{" #{attributes(attrs)}" if attrs}>#{escape_xml(value)}</#{name}>"
      end

      def xml_self_closing(name, attrs) = "<#{name} #{attributes(attrs)}/>"
      def to_iso_date(value) = value.is_a?(Time) ? value.getutc.iso8601(3) : value

      def to_rfc822(value)
        (value.is_a?(Time) ? value : Time.parse(value)).getutc.httpdate
      rescue ArgumentError
        'Invalid Date'
      end

      def join_lines(lines, indent, depth)
        lines.reject(&:empty?).map { |line| (indent * depth) + line }.join("\n")
      end

      private

      def tags(item, *fields)
        fields.map { |field| xml_element(field, item[field]) }
      end

      def section(name, depth, lines)
        prefix = @indent * depth
        "#{prefix}<#{name}>#{@nl}#{join_lines(lines, @indent, depth + 1)}#{@nl}#{prefix}</#{name}>"
      end
    end

    # Render RSS 2.0 and Atom feeds without sharing state with the sitemap buffer.
    module Feeds
      include Xml

      def rss(feed)
        header = join_lines(tags(feed, :title, :description, :link, :language), @indent, 2)
        items = feed.fetch(:items).map { |item| rss_item(item) }
        content = [header, *items].join(@nl)
        channel = "#{@indent}<channel>#{@nl}#{content}#{@nl}#{@indent}</channel>"
        [DECLARATION, '<rss version="2.0">', channel, '</rss>'].join(@nl)
      end

      def atom(feed)
        lines = atom_header(feed)
        entries = feed.fetch(:entries).map { |item| atom_entry(item) }
        [DECLARATION, '<feed xmlns="http://www.w3.org/2005/Atom">',
         join_lines(lines, @indent, 1), *entries, '</feed>'].join(@nl)
      end

      private

      def atom_header(feed)
        lines = tags(feed, :title, :subtitle)
        lines.concat(atom_links(feed, feed[:id]))
        lines << author(feed[:author], 1)
      end

      def atom_links(item, id)
        [xml_self_closing('link', href: item[:link]), xml_element('id', id),
         xml_element('updated', to_iso_date(item[:updated]))]
      end

      def rss_item(item)
        lines = tags(item, :title, :description, :link)
        lines << xml_element('pubDate', to_rfc822(item[:pubDate])) if item[:pubDate]
        lines << xml_element('guid', item[:guid] || item[:link]) << xml_element('author', item[:author])
        lines.concat(categories(item))
        section('item', 2, lines)
      end

      def categories(item, atom: false)
        Array(item[:categories]).map do |term|
          atom ? xml_self_closing('category', term: term) : xml_element('category', term)
        end
      end

      def author(item, level)
        return '' unless item

        lines = tags(item, :name, :email, :uri)
        "<author>#{@nl}#{join_lines(lines, @indent, level + 1)}#{@nl}#{@indent * level}</author>"
      end

      def atom_entry(item)
        lines = tags(item, :title)
        lines.concat(atom_links(item, item[:id] || item[:link]))
        lines.concat(tags(item, :summary)) << xml_element('content', item[:content], type: 'html')
        lines << author(item[:author], 3)
        lines.concat(categories(item, atom: true))
        section('entry', 1, lines)
      end
    end

    # A generation consumes the URLs added since the previous generation.
    class XmlSitemap
      include Feeds

      NS = 'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"'
      XHTML = 'xmlns:xhtml="http://www.w3.org/1999/xhtml"'
      IMAGE = 'xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"'

      def initialize(pretty: false, xsl_url: nil)
        @indent = pretty ? '  ' : ''
        @nl = pretty ? "\n" : ''
        @stylesheet = %(<?xml-stylesheet type="text/xsl" href="#{escape_xml(xsl_url)}"?>) unless xsl_url.to_s.empty?
        @lock = Mutex.new
        @urls = []
      end

      def add_url(url)
        @lock.synchronize { @urls << url }
        nil
      end

      def generate
        @lock.synchronize do
          entries = @urls.map { |url| url_entry(url) }.join(@nl)
          result = [DECLARATION, @stylesheet, "<urlset #{namespaces}>", entries, '</urlset>'].compact.join(@nl)
          @urls.clear
          result
        end
      end

      def generate_index(sitemaps)
        entries = sitemaps.map { |loc| section('sitemap', 1, [xml_element('loc', loc)]) }.join(@nl)
        [DECLARATION, "<sitemapindex #{NS}>", entries, '</sitemapindex>'].join(@nl)
      end

      private

      def namespaces
        parts = [NS]
        parts << XHTML if @urls.any? { |url| url[:alternates]&.any? }
        parts << IMAGE if @urls.any? { |url| url[:images]&.any? }
        parts.join(' ')
      end

      def url_entry(url)
        lines = [xml_element('loc', url[:loc]), xml_element('lastmod', to_iso_date(url[:lastmod]))]
        lines.concat(tags(url, :changefreq, :priority))
        lines.concat(alternates(url))
        Array(url[:images]).each { |image| lines << image_entry(image) }
        section('url', 1, lines)
      end

      def alternates(url)
        Array(url[:alternates]).map do |alt|
          xml_self_closing('xhtml:link', rel: 'alternate', hreflang: alt[:hreflang], href: alt[:href])
        end
      end

      def image_entry(image)
        fields = %i[loc caption title].map { |field| xml_element("image:#{field}", image[field]) }
        "<image:image>#{@nl}#{join_lines(fields, @indent, 4)}#{@nl}#{@indent * 3}</image:image>"
      end
    end
  end
end
