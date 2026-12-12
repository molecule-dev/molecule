# frozen_string_literal: true

require 'open3'
require_relative '../utilities/mail_message'
require_relative '../analytics'

module Molecule
  module Providers
    # Deliver through an explicitly configured executable. Never pass a shell command string.
    class Sendmail
      class DeliveryError < StandardError; end

      def initialize(path: ENV.fetch('SENDMAIL_PATH', '/usr/sbin/sendmail'))
        @path = path
      end

      def send_mail(**message)
        mail = MailMessage.new(message)
        validate(mail)
        deliver(mail)
        { messageId: mail.id, accepted: mail.recipients, rejected: [], response: 'Messages queued for delivery' }
      rescue StandardError => e
        Molecule::Analytics.track_bond_failure(bond: 'emails-sendmail', operation: 'send',
                                               error: { name: 'SendmailError' })
        raise public_error(e), cause: nil
      end

      private

      def validate(mail)
        return unless [mail.sender, *mail.recipients].any? { |address| address.match?(/\A"?-/) }

        raise DeliveryError, 'Sendmail requires valid envelope addresses.'
      end

      def deliver(mail)
        args = [@path, '-i', '-f', mail.sender, *mail.recipients]
        _, _, status = Open3.capture3(*args, stdin_data: mail.encoded.gsub("\r\n", "\n"))
        return if status.success?

        raise DeliveryError, "Sendmail exited with status #{status.exitstatus}." if status.exited?

        raise DeliveryError, "Sendmail was terminated by SIG#{Signal.signame(status.termsig)}."
      end

      def public_error(error)
        return error if error.is_a?(DeliveryError)

        code = error.class.name.split('::').last
        if %w[EACCES ENOENT ENOEXEC EPERM ENOTDIR].include?(code)
          return DeliveryError.new("Sendmail could not be started (#{code}).")
        end

        DeliveryError.new('Sendmail could not queue the message.')
      end
    end
  end
end
