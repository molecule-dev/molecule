# frozen_string_literal: true

require 'digest/sha1'
require 'net/http'
require 'timeout'

module Molecule
  # Only the five-character range prefix leaves the process. Password storage
  # remains the responsibility of the password hashing provider.
  class BreachCheck
    DEFAULT_URL = 'https://api.pwnedpasswords.com/range'

    def initialize(api_url: DEFAULT_URL, user_agent: 'molecule-api-breach-check', padding: true, **options)
      @base = api_url.sub(%r{/+\z}, '')
      @headers = { 'User-Agent' => user_agent }
      @headers['Add-Padding'] = 'true' if padding
      @kind = padding ? 'padded' : 'plain'
      @cache = options[:cache]
      @ttl = options.fetch(:cache_ttl_ms, 60_000)
      @fetch = options.fetch(:fetch, method(:request))
      @timeout = options.fetch(:timeout_ms, 5000)
    end

    def self.sha1_split(plaintext)
      digest = Digest::SHA1.hexdigest(plaintext.encode('UTF-8')).upcase
      { prefix: digest[0, 5], suffix: digest[5..] }
    end

    def self.count_for_suffix(body, suffix)
      body.each_line do |line|
        key, separator, value = line.partition(':')
        next if separator.empty? || !key.casecmp?(suffix)

        return [value.to_i, 0].max
      end
      0
    end

    def check_password(plaintext)
      parts = BreachCheck.sha1_split(plaintext)
      count = BreachCheck.count_for_suffix(range(parts[:prefix]), parts[:suffix])
      { pwned: count.positive?, count: }
    end

    private

    def range(prefix)
      key = "breach-check:#{prefix}:#{@kind}"
      cached = @cache&.get(key)
      return cached if cached.is_a?(String)

      response = Timeout.timeout(@timeout.fdiv(1000)) { @fetch.call("#{@base}/#{prefix}", @headers) }
      unless response.code.to_i.between?(200, 299)
        raise "breach-check: HIBP API returned #{response.code} #{response.message}"
      end

      @cache&.set(key, response.body, @ttl)
      response.body
    end

    def request(url, headers)
      Net::HTTP.get_response(URI(url), headers)
    end
  end
end
