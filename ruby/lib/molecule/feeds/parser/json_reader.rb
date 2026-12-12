# frozen_string_literal: true

require_relative 'reader'

module Molecule
  module Feeds
    # Accept both the legacy author and JSON Feed 1.1 authors array.
    class JsonReader < Reader
      def parse(body, format)
        data = JSON.parse(body, symbolize_names: true)
        data = {} if data.is_a?(Array)
        raise FeedParseError.new('JSON Feed body is not an object', format) unless data.is_a?(Hash)

        items = Array(data[:items]).grep(Hash).map { |item| read_item(item) }
        { feed: metadata(data).merge(format:), items: }
      rescue JSON::ParserError
        raise FeedParseError.new('Invalid JSON Feed body', format)
      end

      private

      def image(data) = string(data[:icon]) || string(data[:favicon])
      def link(item) = string(item[:url]) || string(item[:external_url])

      def metadata(data)
        { title: data[:title].is_a?(String) ? data[:title] : '', description: string(data[:description]),
          link: string(data[:home_page_url]), feedUrl: string(data[:feed_url]), language: string(data[:language]),
          author: author(data), imageUrl: image(data) }.compact
      end

      def author(data)
        person = data.key?(:author) && !data[:author].nil? ? data[:author] : data[:authors]
        person = person.first while person.is_a?(Array)
        return string(person) unless person.is_a?(Hash)

        string(person[:name]) || string(person[:url])
      end

      def read_item(item)
        entry(title: string(item[:title]), guid: string(item[:id]), author: author(item),
              link: link(item), summary: string(item[:summary]),
              content: string(item[:content_html]) || string(item[:content_text]), **media(item))
      end

      def media(item)
        { categories: Array(item[:tags]).grep(String).reject(&:empty?),
          publishedAt: to_iso(item[:date_published]), updatedAt: to_iso(item[:date_modified]),
          enclosures: Array(item[:attachments]).grep(Hash).filter_map { |file| enclosure(file) } }
      end

      def enclosure(file)
        url = string(file[:url])
        return unless url

        { url:, title: string(file[:title]), type: string(file[:mime_type]),
          length: nonnegative(file[:size_in_bytes]), durationSeconds: nonnegative(file[:duration_in_seconds]) }.compact
      end
    end
  end
end
