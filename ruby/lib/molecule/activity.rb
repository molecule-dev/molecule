# frozen_string_literal: true

require_relative 'bond'

module Molecule
  # Activity collection is optional and never interrupts application work.
  module Activity
    def self.sink=(sink)
      Bond.bond('activity-sink', sink)
    end

    def self.sink = Bond.get('activity-sink')
    def self.sink? = Bond.bonded?('activity-sink')

    def self.record(event)
      sink&.record(event)
      nil
    rescue StandardError => e
      message = "Activity sink failed to record event; continuing (best-effort) (#{e.class})"
      logger = Bond.get(:logger)
      logger ? logger.warn(message) : warn(message)
      nil
    end
  end
end
