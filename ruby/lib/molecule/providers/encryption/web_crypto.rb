# frozen_string_literal: true

require_relative 'gcm'

module Molecule
  module Providers
    # Compatible with Web Crypto's versioned AES-256-GCM ciphertext and SHA-256 digests.
    class WebCrypto
      KEY = /\A[a-fA-F0-9]{64}\z/
      FORMAT = /\Av(\d{1,5}):([a-f0-9]{24}):([a-f0-9]{32}):((?:[a-f0-9]{2})*)\z/

      def initialize(key:, key_version: 1, prior_keys: [], algorithm: 'aes-256-gcm')
        raise ArgumentError, 'The Web Crypto encryption bond supports AES-256-GCM.' unless algorithm == 'aes-256-gcm'

        @lock = Mutex.new
        validate_version(key_version)
        @version = key_version
        @keys = { key_version => decode_key(key) }
        prior_keys.each { |prior| add_prior(**prior) }
      end

      def encrypt(plaintext, context = nil)
        version, key = current
        iv = SecureRandom.random_bytes(12)
        body, tag = Gcm.seal(key, iv, plaintext, context)
        ["v#{version}", *[iv, tag, body].map { |part| part.unpack1('H*') }].join(':')
      end

      def decrypt(ciphertext, context = nil)
        version, iv, tag, body = parse(ciphertext)
        key = lookup(version)
        raise ArgumentError, missing_key(version) unless key

        Gcm.open(key, iv, body, tag, context).force_encoding('UTF-8').scrub
      end

      def digest(data) = OpenSSL::Digest::SHA256.hexdigest(data)

      def verify(data, hashed)
        hashed.is_a?(String) && hashed.bytesize == 64 && OpenSSL.fixed_length_secure_compare(digest(data), hashed)
      end

      def rotate_key(old_key, new_key)
        @lock.synchronize do
          check_current(old_key)
          next_version = @keys.keys.max + 1
          validate_version(next_version)
          @keys[next_version] = decode_key(new_key)
          @version = next_version
        end
        nil
      end

      private

      def current = @lock.synchronize { [@version, @keys.fetch(@version)] }
      def lookup(version) = @lock.synchronize { @keys[version] }

      def check_current(old_key)
        return if OpenSSL.fixed_length_secure_compare(@keys.fetch(@version), decode_key(old_key))

        raise ArgumentError, 'Old key does not match the current key.'
      end

      def add_prior(version:, key:)
        validate_version(version)
        raise ArgumentError, 'Duplicate AES key version.' if @keys.key?(version)

        @keys[version] = decode_key(key)
      end

      def decode_key(key)
        raise ArgumentError, 'AES-256-GCM requires a 64-digit hexadecimal key.' unless KEY.match?(key)

        [key].pack('H*')
      end

      def validate_version(version)
        return if version.is_a?(Integer) && version.between?(0, 65_535)

        raise ArgumentError, 'AES key version must be an integer from 0 to 65535.'
      end

      def parse(ciphertext)
        match = FORMAT.match(ciphertext)
        raise ArgumentError, 'Invalid AES ciphertext format.' unless match

        [match[1].to_i, *match.captures.drop(1).map { |hex| [hex].pack('H*') }]
      end

      def missing_key(_version) = 'The ciphertext key version is unavailable.'
    end
  end
end
