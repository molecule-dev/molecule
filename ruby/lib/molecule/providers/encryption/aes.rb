# frozen_string_literal: true

require_relative 'web_crypto'
require_relative 'stream'

module Molecule
  module Providers
    # Node AES supports chunked authenticated streams as well as versioned strings.
    class Aes < WebCrypto
      def initialize(key:, key_version: 1, prior_keys: [], stream_chunk_bytes: 1_048_576)
        @chunk_bytes = stream_chunk_bytes
        super(key:, key_version:, prior_keys:)
      end

      def encrypt_stream(io, context: nil, chunk_bytes: @chunk_bytes)
        version, key = current
        EncryptedStream.new(context).encrypt(io, key, version, chunk_bytes)
      end

      def decrypt_stream(io, context: nil)
        EncryptedStream.new(context).decrypt(io, method(:stream_key))
      end

      def rotate_key(old_key, new_key)
        next_key = decode_key(new_key, 'newKey')
        @lock.synchronize do
          check_current(old_key)
          version = next_version
          @keys[version] = next_key
          @version = version
        end
        nil
      end

      private

      def next_version
        version = @keys.keys.max + 1
        raise ArgumentError, 'rotateKey: no key version left below 65536; prune old versions first.' if version > 65_535

        version
      end

      def stream_key(version)
        lookup(version) || raise(EncryptionStreamError.new('unknown-key-version', missing_key(version)))
      end

      def check_current(old_key)
        return if KEY.match?(old_key) && OpenSSL.fixed_length_secure_compare(@keys.fetch(@version), decode_key(old_key))

        raise ArgumentError, 'Old key does not match the current encryption key'
      end

      def add_prior(version:, key:)
        decoded = decode_key(key, "priorKeys[v#{version}]")
        validate_version(version, 'priorKeys versions must be integers')
        if version == @version
          raise ArgumentError, "priorKeys[v#{version}] names the current keyVersion; prior versions must differ."
        end

        @keys[version] = decoded
      end

      def decode_key(key, label = 'key')
        return super(key) if KEY.match?(key)

        raise ArgumentError, "Invalid AES #{label}: expected exactly 64 hex characters (a 256-bit key); " \
                             "got #{key.length} character(s). Generate one with `openssl rand -hex 32`."
      end

      def validate_version(version, label = 'keyVersion must be an integer')
        return if version.is_a?(Integer) && version.between?(0, 65_535)

        raise ArgumentError, "#{label} from 0 to 65535 (got #{version})."
      end

      def missing_key(version)
        "No encryption key available for key version #{version}; " \
          'seed it via priorKeys or do not prune it before re-encrypting its ciphertext'
      end

      def parse(ciphertext)
        version, *parts = ciphertext.split(':', -1)
        raise ArgumentError, 'Invalid ciphertext format' unless parts.size == 3
        unless /\Av\d+\z/.match?(version)
          raise ArgumentError, 'Invalid ciphertext format: missing or malformed key version prefix'
        end
        raise ArgumentError, 'Invalid ciphertext format' unless parts.all? do |part|
          /\A(?:[\da-fA-F]{2})*\z/.match?(part)
        end

        [version[1..].to_i, *parts.map { |hex| [hex].pack('H*') }]
      end
    end
  end
end
