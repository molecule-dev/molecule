# frozen_string_literal: true

require_relative 'core'

module Molecule
  # Versioned encryption operations and provider-independent stream error classification.
  module Encryption
    extend Core

    bond_type 'encryption',
              error: "Encryption provider not configured. Bond one first using bond('encryption', provider)."
    STREAM_FORMAT = 'mol-aead-chunked-v2'
    ERROR_CODES = %w[bad-header unknown-key-version unknown-key auth truncated overflow internal].freeze

    def self.encrypt(plaintext, context = nil) = provider.encrypt(plaintext, context)
    def self.decrypt(ciphertext, context = nil) = provider.decrypt(ciphertext, context)
    def self.digest(data) = provider.digest(data)
    def self.verify(data, hashed) = provider.verify(data, hashed)
    def self.rotate_key(old_key, new_key) = provider.rotate_key(old_key, new_key)
    def self.stream?(adapter) = adapter.respond_to?(:encrypt_stream) && adapter.respond_to?(:decrypt_stream)
    def self.stream_error?(exception) = exception.is_a?(EncryptionStreamError) && ERROR_CODES.include?(exception.code)
  end

  # Callers can distinguish malformed headers and authentication failures from missing keys.
  class EncryptionStreamError < StandardError
    attr_reader :code

    def initialize(code, message)
      @code = code
      super(message)
    end
  end
end
