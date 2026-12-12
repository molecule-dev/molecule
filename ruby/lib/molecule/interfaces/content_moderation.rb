# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # The moderation policy is separate from the optional scoring service.
  module ContentModeration
    extend Interface

    configure_interface 'content-moderation',
                        missing: 'Content moderation provider not configured. Bond a content-moderation provider first.'

    def self.classifier=(instance)
      Bond.bond('content-classifier', instance)
    end

    def self.classifier = Bond.get('content-classifier')
    def self.classifier? = Bond.bonded?('content-classifier')

    def self.require_classifier
      classifier || raise(Bond::ConfigurationError,
                          'Content classifier not configured. Bond one with setClassifier() ' \
                          '(e.g. @molecule/api-content-moderation-openai).')
    end
  end
end
