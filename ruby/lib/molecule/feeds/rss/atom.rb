# frozen_string_literal: true

require_relative 'utilities'

module Molecule
  module Feeds
    # Atom 1.0 uses the feed update date as a fallback for undated entries.
    class Atom < Writer
      def render
        @date = to_iso(@feed[:updatedAt]) || Time.now.utc.iso8601(3)
        attrs = ' xmlns="http://www.w3.org/2005/Atom"'
        attrs += %( xml:lang="#{escape_attr(@feed[:language])}") if present?(@feed[:language])
        parts = [header, links, authors(@feed), entries]
        [@declaration, section('feed', parts, attrs)].join(@separator)
      end

      private

      def entries = @feed[:items].map { |item| entry(item) }

      def header
        [tag('id', @feed[:feedUrl] || @feed[:link]), tag('title', @feed[:title]),
         optional('subtitle', @feed[:description]), tag('updated', @date)]
      end

      def links
        url = @feed[:feedUrl]
        own = element('link', rel: 'self', href: url, type: 'application/atom+xml') if present?(url)
        [element('link', rel: 'alternate', href: @feed[:link]), own, link('logo', @feed[:imageUrl]),
         link('icon', @feed[:imageUrl]), optional('rights', @feed[:copyright])]
      end

      def authors(record)
        Array(record[:authors]).map do |person|
          name = present?(person[:name]) ? person[:name] : 'Anonymous'
          section('author', [tag('name', name), optional('email', person[:email]), link('uri', person[:url])])
        end
      end

      def entry(item)
        category = Array(item[:categories]).map { |term| element('category', term:) }
        enclosures = Array(item[:enclosures]).map { |file| enclosure(file) }
        section('entry', [identity(item), authors(item), category, content(item), enclosures])
      end

      def identity(item)
        alternate = element('link', rel: 'alternate', href: item[:link]) if present?(item[:link])
        published = to_iso(item[:publishedAt])
        [tag('id', item[:id]), tag('title', item[:title]), alternate,
         tag('updated', to_iso(item[:updatedAt]) || published || @date), optional('published', published)]
      end

      def content(item)
        summary = %(<summary type="html">#{wrap_cdata(item[:summary])}</summary>) if item.key?(:summary)
        return summary unless item.key?(:content)

        html = item[:contentIsHtml] != false
        body = html ? wrap_cdata(item[:content]) : escape_xml(item[:content])
        [summary, %(<content type="#{html ? 'html' : 'text'}">#{body}</content>)]
      end

      def enclosure(file)
        attrs = { rel: 'enclosure', href: file[:url], type: file[:type] || 'application/octet-stream' }
        attrs[:length] = file[:length] if file[:length].is_a?(Numeric) && file[:length].finite?
        attrs[:title] = file[:title] if present?(file[:title])
        element('link', **attrs)
      end
    end
  end
end
