# frozen_string_literal: true

require 'base64'
require_relative '../../encryption'
require_relative '../../uploads'

module Molecule
  module Providers
    # Adapt the authenticated chunk enumerator to the IO interface of storage bonds.
    class UploadStream
      def initialize(chunks, source)
        @chunks = chunks
        @source = source
        @buffer = ''.b
      end

      def read(length = nil, output = nil)
        raise IOError, 'closed stream' unless @source
        raise ArgumentError, 'negative length' if length.to_i.negative?

        fill(length)
        take_bytes(length, output)
      end

      def take_bytes(length, output)
        bytes = @buffer.slice!(0, length || @buffer.bytesize)
        output&.replace(bytes)
        return if bytes.empty? && length.to_i.positive?

        output || bytes
      end

      def close
        @source&.close
        @source = nil
        @chunks = nil
        @buffer.clear
      end

      private

      def fill(length)
        @buffer << @chunks.next while @chunks && (!length || @buffer.bytesize < length)
      rescue StopIteration
        @chunks = nil
      end
    end

    # Store only ciphertext. The context carried by the identifier is authenticated
    # by the stream and can additionally be checked against the caller's tenant.
    class EncryptedUploads
      class ContextMismatch < StandardError; end
      class Unavailable < StandardError; end

      attr_reader :inner

      def initialize(inner:, encryption: nil, context: nil, chunk_bytes: nil)
        @inner = inner
        @encryption = encryption
        @context = context
        @options = { chunk_bytes: }.compact
      end

      def encode_id(context, id)
        "enc1.#{Base64.urlsafe_encode64(context, padding: false)}.#{id}"
      end

      def parse_id(id)
        match = /\Aenc1\.([A-Za-z0-9_-]+)\.(.+)\z/m.match(id)
        return unless match

        { context: Base64.urlsafe_decode64(match[1]).force_encoding('UTF-8').scrub, innerId: match[2] }
      rescue ArgumentError
        nil
      end

      def encrypted_id?(id) = !parse_id(id).nil?

      def upload(fieldname, stream, info)
        context = context_for(fieldname, info)
        cipher = encryption.encrypt_stream(stream, context:, **@options)
        file = inner.upload(fieldname, UploadStream.new(cipher, stream), info)
        file.merge(id: encode_id(context, file.fetch(:id)), fieldname:, filename: info[:filename].to_s,
                   encoding: info[:encoding], mimetype: info[:mimeType])
      end

      def get_file(id, expect_context: nil)
        raise 'The inner upload provider does not implement getFile.' unless inner.respond_to?(:get_file)

        parsed = parse_id(id)
        return inner.get_file(id) unless parsed

        context = parsed.fetch(:context)
        if expect_context && context != expect_context
          raise ContextMismatch, 'The file id carries a different encryption context than the one expected.'
        end

        decrypt(parsed[:innerId], context)
      end

      def delete_file(id) = inner.delete_file(parse_id(id)&.fetch(:innerId) || id)

      def abort_upload(file)
        id = file.fetch(:id)
        inner.abort_upload(file.merge(id: parse_id(id)&.fetch(:innerId) || id))
      end

      private

      def decrypt(id, context)
        provider = encryption
        stream = inner.get_file(id)
        UploadStream.new(provider.decrypt_stream(stream, context:), stream) if stream
      end

      def context_for(fieldname, info)
        return fieldname unless @context

        context = @context.call(fieldname:, filename: info[:filename].to_s, mimeType: info[:mimeType])
        return context if context.is_a?(String) && !context.empty?

        raise ArgumentError, 'The encryption context must be a non-empty string.'
      end

      def encryption
        provider = @encryption || Bond.get(:encryption)
        return provider if Encryption.stream?(provider)

        unless provider
          raise Unavailable, 'No encryption provider is bonded; bond one with stream encryption, ' \
                             'e.g. @molecule/api-encryption-aes.'
        end
        raise Unavailable, 'The bonded encryption provider has no stream encryption; bond one that does, ' \
                           'e.g. @molecule/api-encryption-aes.'
      end
    end
  end
end
