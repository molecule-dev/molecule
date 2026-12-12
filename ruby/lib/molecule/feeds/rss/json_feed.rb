# frozen_string_literal: true

require_relative 'utilities'

module Molecule
  module Feeds
    # JSON Feed 1.1 uses different field names for channel and item links.
    class JsonFeed < Writer
      def render
        out = { version: 'https://jsonfeed.org/version/1.1', title: @feed[:title], home_page_url: @feed[:link] }
        out.merge!(metadata)
        out[:items] = @feed[:items].map { |item| entry(item) }
        @pretty ? JSON.pretty_generate(out) : JSON.generate(out)
      end

      private

      def metadata
        out = { feed_url: @feed[:feedUrl], description: @feed[:description], language: @feed[:language],
                icon: @feed[:imageUrl], favicon: @feed[:imageUrl] }.select { |_, v| present?(v) }
        authors(out, @feed)
        out
      end

      def authors(out, record)
        return if Array(record[:authors]).empty?

        out[:authors] = record[:authors].map do |person|
          { name: person[:name], url: person[:url], avatar: person[:avatarUrl] }.select { |_, v| present?(v) }
        end
      end

      def item_text(item)
        out = item.slice(:id, :title)
        out.merge!(url: item[:link], external_url: item[:link]) if present?(item[:link])
        out[:summary] = item[:summary] if item.key?(:summary)
        field = item[:contentIsHtml] == false ? :content_text : :content_html
        out[field] = item[:content] if item.key?(:content)
        out
      end

      def entry(item)
        out = item_text(item)
        out.merge!({ date_published: to_iso(item[:publishedAt]), date_modified: to_iso(item[:updatedAt]) }.compact)
        authors(out, item)
        attachments(out, item)
        out
      end

      def attachments(out, item)
        out[:tags] = item[:categories] unless Array(item[:categories]).empty?
        return if Array(item[:enclosures]).empty?

        out[:attachments] = item[:enclosures].map { |file| attachment(file) }
      end

      def attachment(file)
        fields = { url: file[:url], mime_type: file[:type] || 'application/octet-stream' }
        fields[:size_in_bytes] = file[:length] if file[:length].is_a?(Numeric)
        fields[:duration_in_seconds] = file[:durationSeconds] if file[:durationSeconds].is_a?(Numeric)
        fields[:title] = file[:title] if present?(file[:title])
        fields
      end
    end
  end
end
