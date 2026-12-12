# frozen_string_literal: true

require_relative '../../encryption'
require_relative 'gcm'

module Molecule
  module Providers
    # Key derivation is domain separated from the key identifier.
    module StreamKeys
      private

      def key_id(key)
        OpenSSL::HMAC.digest('SHA256', key, "#{Encryption::STREAM_FORMAT}/kid")[0, 8]
      end

      def derive(key, salt)
        material = OpenSSL::KDF.hkdf(key, salt:, info: Encryption::STREAM_FORMAT, length: 40, hash: 'SHA256')
        @key, @prefix = material.unpack('a32a8')
      end
    end

    # Chunked v2 uses an authenticated final record even for an exact multiple of the chunk size.
    class EncryptedStream
      include StreamKeys

      MAGIC = 'MOLAEAD2'
      RANGE = (4096..16_777_216)
      HEADER = 54
      TAG = 16
      FORMAT = 'a8nNa32a8'

      def initialize(context)
        @context = context.to_s.b
        @counter = 0
      end

      def encrypt(io, key, version, chunk_bytes)
        return enum_for(__method__, io, key, version, chunk_bytes) unless block_given?

        prepare(key, version, chunk_bytes)
        yield @header
        loop do
          bytes = io.read(chunk_bytes) || ''.b
          final = bytes.bytesize < chunk_bytes
          yield seal(bytes, final)
          break if final
        end
      end

      def decrypt(io, resolver)
        return enum_for(__method__, io, resolver) unless block_given?

        size = parse_header(io.read(HEADER) || ''.b, resolver) + TAG
        loop do
          record = io.read(size) || ''.b
          truncated if record.bytesize < TAG
          final = record.bytesize < size
          yield unseal(record, final)
          break if final
        end
      end

      private

      def fail_stream(code, message)
        raise EncryptionStreamError.new(code, message)
      end

      def prepare(key, version, size)
        unless size.is_a?(Integer) && RANGE.cover?(size)
          fail_stream('internal',
                      "Stream chunk size must be a whole number of bytes between 4096 and 16777216; got #{size}.")
        end
        salt = SecureRandom.random_bytes(32)
        @header = [MAGIC, version, size, salt, key_id(key)].pack(FORMAT)
        derive(key, salt)
      end

      def parse_header(bytes, resolver)
        @header = bytes
        check_header(bytes)
        _, version, size, salt, identifier = bytes.unpack(FORMAT)
        unless RANGE.cover?(size)
          fail_stream('bad-header', "The encrypted stream's header names an invalid chunk size (#{size} bytes).")
        end
        key = resolver.call(version)
        verify_key(key, identifier, version)
        derive(key, salt)
        size
      end

      def check_header(bytes)
        if bytes.bytesize < HEADER
          fail_stream('bad-header',
                      "The encrypted stream ended before its 54-byte header was complete (#{bytes.bytesize} byte(s)).")
        end
        return if bytes.start_with?(MAGIC)

        fail_stream('bad-header', 'This is not an encrypted stream (its header does not start with MOLAEAD2).')
      end

      def verify_key(key, identifier, version)
        return if OpenSSL.fixed_length_secure_compare(key_id(key), identifier)

        fail_stream('unknown-key', 'The encrypted stream was written under a different key for key version ' \
                                   "#{version} than the one configured (key id mismatch). " \
                                   'Check the encryption key configuration.')
      end

      def truncated
        fail_stream('truncated', "The encrypted stream was truncated: it ended after #{@counter} chunk(s) " \
                                 'without its final chunk.')
      end

      def parameters(final)
        fail_stream('overflow', 'The encrypted stream has more than 2^32 chunks.') if @counter > 0xffff_ffff

        index = [@counter].pack('N')
        [@prefix + index, @header + @context + index + (final ? "\x01" : "\x00")]
      end

      def seal(data, final)
        nonce, aad = parameters(final)
        output = Gcm.seal(@key, nonce, data, aad).join
        @counter += 1
        output
      end

      def unseal(record, final)
        nonce, aad = parameters(final)
        output = Gcm.open(@key, nonce, record[...-TAG], record[-TAG..], aad)
        @counter += 1
        output
      rescue OpenSSL::Cipher::CipherError
        fail_stream('auth', "Chunk #{@counter} of the encrypted stream failed authentication: the data or header was " \
                            'altered, chunks were reordered or cut, or the context does not match.')
      end
    end
  end
end
