# frozen_string_literal: true

require_relative 'rss/atom'
require_relative 'rss/channel'
require_relative 'rss/json_feed'

module Molecule
  module Feeds
    # Serialize feeds directly or serve them through an extension-aware handler.
    module Rss
      extend Utilities

      TYPES = { 'rss-2.0' => 'application/rss+xml; charset=utf-8', 'atom-1.0' => 'application/atom+xml; charset=utf-8',
                'json-feed' => 'application/feed+json; charset=utf-8' }.freeze
      EXTENSIONS = { 'rss' => 'rss-2.0', 'atom' => 'atom-1.0', 'json' => 'json-feed' }.freeze
      WRITERS = { 'rss-2.0' => Channel, 'atom-1.0' => Atom, 'json-feed' => JsonFeed }.freeze

      def self.serialize_feed(feed, format, options = {})
        format = 'json-feed' unless WRITERS.key?(format)
        assert_feed_shape(feed, format)
        WRITERS.fetch(format).new(feed, { pretty: format != 'json-feed' }.merge(options)).render
      end

      def self.serialize_rss2(feed, options = {}) = serialize_feed(feed, 'rss-2.0', options)
      def self.serialize_atom1(feed, options = {}) = serialize_feed(feed, 'atom-1.0', options)
      def self.serialize_json_feed(feed, options = {}) = serialize_feed(feed, 'json-feed', options)
      def self.create_feed_handler(**) = Handler.new(**)

      # Each format has a separate cache entry shared by all of its URL extensions.
      class Handler
        def initialize(load_feed:, cache_ttl_ms: 60_000, extensions: {}, on_error: nil)
          @load = load_feed
          @ttl = cache_ttl_ms
          @extensions = EXTENSIONS.merge(extensions.transform_keys(&:to_s))
          @on_error = on_error
          @cache = {}
          @lock = Mutex.new
        end

        def call(request)
          format = @extensions[request[:extension].to_s.downcase]
          return { status: 404, headers: {}, body: '' } unless format

          entry = @lock.synchronize { read(format) }
          response(request, format, entry)
        rescue StandardError => e
          @on_error&.call(e)
          { status: 503, headers: {}, body: '' }
        end

        private

        def response(request, format, entry)
          etag = entry.fetch(:etag)
          return { status: 304, headers: { 'ETag' => etag }, body: '' } if request[:ifNoneMatch] == etag

          control = @ttl.positive? ? "public, max-age=#{@ttl / 1000}" : 'no-store'
          headers = { 'Content-Type' => TYPES.fetch(format), 'ETag' => etag, 'Cache-Control' => control }
          { status: 200, headers:, body: entry.fetch(:body) }
        end

        def read(format)
          now = Process.clock_gettime(Process::CLOCK_MONOTONIC, :millisecond)
          entry = @cache[format]
          return entry if entry && now - entry[:generated] <= @ttl

          body = Rss.serialize_feed(@load.call, format).freeze
          entry = { body:, generated: now, etag: digest(body) }
          @cache[format] = entry if @ttl.positive?
          entry
        end

        def digest(body)
          value = body.encode('UTF-16LE').unpack('v*').reduce(5381) { |hash, unit| ((hash * 33) ^ unit) & 0xffffffff }
          %("#{value.to_s(36)}")
        end
      end
    end
  end
end
