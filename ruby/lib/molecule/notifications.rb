# frozen_string_literal: true

require 'time'
require_relative 'bond'

module Molecule
  # Each channel settles independently and results retain registration order.
  module Notifications
    def self.register(name, instance) = Bond.bond('notifications', name, instance)
    def self.provider(name) = Bond.get('notifications', name)
    def self.providers = Bond.get_all('notifications')
    def self.provider? = !providers.empty?

    def self.notify_all(notification)
      channels = providers
      if channels.empty?
        Bond.logger.warn('No notification providers configured. Notification not sent.')
        return []
      end

      sent_at = Time.now.utc.iso8601(3)
      jobs = channels.transform_values { |instance| Thread.new { deliver(instance, notification) } }
      jobs.map { |name, job| report(name, job.value).merge(channel: name, sentAt: sent_at) }
    end

    def self.deliver(instance, notification)
      instance.deliver(notification)
    rescue StandardError => e
      e
    end

    def self.report(name, result)
      if result.is_a?(Exception)
        Bond.logger.error("Notification channel '#{name}' threw: #{result.message}")
        return { success: false, error: result.message }
      end

      Bond.logger.warn("Notification channel '#{name}' failed: #{result[:error]}") unless result[:success]
      result
    end
    private_class_method :deliver, :report
  end
end
