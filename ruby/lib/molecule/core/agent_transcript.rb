# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-agent-transcript.
  module AgentTranscript
    extend Core

    bond_type 'agent-transcript', error: 'Agent transcript reader not configured. Call setProvider() first.'

    def self.can_read_transcript(input)
      provider.detect(input)
    end

    def self.read_transcript(input)
      provider.read(input)
    end
  end
end
