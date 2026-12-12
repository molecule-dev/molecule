# frozen_string_literal: true

module Molecule
  module Providers
    module Channels
      # Outbound Send API builders and inbound webhook normalizers for Messenger.
      module MessengerPayloads
        MAX_TEMPLATE_BUTTONS = 3
        CONTENT_TYPES = { 'image' => 'image/*', 'video' => 'video/*', 'audio' => 'audio/*',
                          'file' => 'application/octet-stream' }.freeze

        private

        def build_message_part(message)
          kind = field(message, :kind).to_s
          return media_part(field(message, :attachments).first) if media_message?(kind, message)
          return rich_part(field(message, :text), field(message, :buttons)) if rich_message?(kind, message)

          text = field(message, :text)
          text.nil? ? {} : { text: }
        end

        def media_message?(kind, message) = kind == 'media' && !Array(field(message, :attachments)).empty?
        def rich_message?(kind, message) = kind == 'rich' && !Array(field(message, :buttons)).empty?

        def media_part(first)
          url = field(first, :url)
          payload = present?(url) ? { url:, is_reusable: false } : {}
          { attachment: { type: pick_attachment_type(first), payload: } }
        end

        def rich_part(text, buttons)
          return button_template(text, buttons) if buttons.length <= MAX_TEMPLATE_BUTTONS

          part = { quick_replies: buttons.map do |btn|
            { content_type: 'text', title: field(btn, :label), payload: field(btn, :value) }
          end }
          part[:text] = text unless text.nil?
          part
        end

        def button_template(text, buttons)
          items = buttons.map { |btn| { type: 'postback', title: field(btn, :label), payload: field(btn, :value) } }
          { attachment: { type: 'template', payload: { template_type: 'button', text: text || '', buttons: items } } }
        end

        def pick_attachment_type(attachment)
          content_type = field(attachment, :contentType).to_s.downcase
          return 'image' if content_type.start_with?('image/')
          return 'video' if content_type.start_with?('video/')
          return 'audio' if content_type.start_with?('audio/')

          attachment_type_from_filename(field(attachment, :filename).to_s.downcase)
        end

        def attachment_type_from_filename(filename)
          return 'image' if /\.(?:png|jpg|jpeg|gif|webp|bmp)\z/.match?(filename)
          return 'video' if /\.(?:mp4|mov|webm|avi|mkv)\z/.match?(filename)
          return 'audio' if /\.(?:mp3|wav|ogg|m4a|aac|flac)\z/.match?(filename)

          'file'
        end

        def inbound_from_messaging(messaging, full_payload)
          result = { from: dig_field(messaging, :sender, :id) || '', channel: 'messenger',
                     payload: full_payload, receivedAt: messaging_timestamp(messaging) }
          dispatch_messaging_variant(result, messaging)
        end

        def messaging_timestamp(messaging)
          ts = field(messaging, :timestamp)
          ts.is_a?(Numeric) && !ts.zero? ? Time.at(Rational(ts, 1000)).utc : Time.now.utc
        end

        def dispatch_messaging_variant(result, messaging)
          return populate_message(result, field(messaging, :message)) if field(messaging, :message)
          return populate_postback(result, field(messaging, :postback)) if field(messaging, :postback)
          return result if field(messaging, :delivery) || field(messaging, :read)

          raise 'Messenger inbound payload did not match a supported messaging variant.'
        end

        def populate_message(result, msg)
          text = coalesce(dig_field(msg, :quick_reply, :payload), field(msg, :text))
          result[:text] = text unless text.nil?
          attachments = normalize_inbound_attachments(field(msg, :attachments))
          result[:attachments] = attachments unless attachments.empty?
          result
        end

        def populate_postback(result, postback)
          text = coalesce(field(postback, :payload), field(postback, :title))
          result[:text] = text unless text.nil?
          result
        end

        def normalize_inbound_attachments(attachments)
          return [] unless attachments.is_a?(Array) && !attachments.empty?

          attachments.map do |att|
            url = dig_field(att, :payload, :url)
            content_type = CONTENT_TYPES[field(att, :type)]
            { url: present?(url) ? url : nil, contentType: content_type }.compact
          end
        end
      end
    end
  end
end
