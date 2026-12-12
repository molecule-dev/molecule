# frozen_string_literal: true

require 'mail'

module Molecule
  # The SMTP envelope includes blind recipients, but the encoded message never exposes them.
  class MailMessage
    attr_reader :sender, :recipients, :encoded, :id

    def initialize(message, local_files: false)
      mail = Mail.new
      envelope(mail, message)
      parts(mail, message)
      message.fetch(:attachments, []).each { |item| attach(mail, item, local_files) }
      @sender = mail.from.first
      @recipients = mail.destinations.uniq
      @encoded = mail.encoded
      @id = "<#{mail.message_id}>"
    end

    private

    def envelope(mail, message)
      %i[from to cc bcc subject].each { |key| mail[key.to_s] = message[key] if message[key] }
      mail.reply_to = message[:replyTo] if message[:replyTo]
      headers(mail, message.fetch(:headers, {}))
    end

    def headers(mail, values)
      values.each do |name, value|
        raise ArgumentError, 'Invalid mail header' if name.to_s.match?(/[\r\n:]/) || value.to_s.match?(/[\r\n]/)

        Array(value).each { |item| mail[name.to_s] = item }
      end
    end

    def parts(mail, message)
      mail.text_part = Mail::Part.new(content_type: 'text/plain; charset=UTF-8', body: message[:text]) if message[:text]
      return unless message[:html]

      mail.html_part = Mail::Part.new(content_type: 'text/html; charset=UTF-8', body: message[:html])
    end

    def attach(mail, item, local_files)
      if item[:path]
        raise ArgumentError, 'File access disabled' unless local_files

        content = File.binread(item.fetch(:path))
      else
        content = item.fetch(:content)
      end
      mail.attachments[item.fetch(:filename)] = { mime_type: item[:contentType], content: }.compact
    end
  end
end
