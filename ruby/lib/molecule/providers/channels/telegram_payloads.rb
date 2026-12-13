# frozen_string_literal: true

module Molecule
  module Providers
    module Channels
      # Outbound Bot API builders and inbound Update normalizers for Telegram.
      module TelegramPayloads
        MAX_SAFE_INTEGER = 9_007_199_254_740_991

        private

        def pick_bot_method(message)
          attachments = field(message, :attachments)
          media = field(message, :kind).to_s == 'media' && attachments.is_a?(Array) && !attachments.empty?
          return 'sendMessage' unless media

          image_attachment?(attachments.first) ? 'sendPhoto' : 'sendDocument'
        end

        def image_attachment?(attachment)
          return false unless attachment.is_a?(Hash)
          return true if field(attachment, :contentType).to_s.start_with?('image/')

          /\.(?:png|jpg|jpeg|gif|webp)\z/i.match?(field(attachment, :filename).to_s)
        end

        def build_request_body(to, message, bot_method)
          body = { chat_id: to }
          add_thread_id(body, field(message, :thread_id))
          text = field(message, :text)
          body[:parse_mode] = @default_parse_mode if present?(text)
          fill_body_content(body, message, text, bot_method)
          add_inline_keyboard(body, field(message, :buttons))
          body
        end

        def add_thread_id(body, thread_id)
          return unless present?(thread_id)

          parsed = Integer(thread_id.to_s, 10, exception: false) || Float(thread_id.to_s, exception: false)
          body[:message_thread_id] = parsed&.finite? ? parsed : thread_id
        end

        def fill_body_content(body, message, text, bot_method)
          if bot_method == 'sendMessage'
            body[:text] = text unless text.nil?
            return
          end
          fill_media_content(body, field(message, :attachments)&.first, text, bot_method)
        end

        def fill_media_content(body, att, text, bot_method)
          return unless att.is_a?(Hash)

          url = field(att, :url)
          body[bot_method == 'sendPhoto' ? :photo : :document] = url if present?(url)
          caption = text.nil? ? field(att, :caption) : text
          body[:caption] = caption unless caption.nil?
        end

        def add_inline_keyboard(body, buttons)
          return unless buttons.is_a?(Array) && !buttons.empty?

          row = buttons.map { |btn| { text: field(btn, :label), callback_data: field(btn, :value) } }
          body[:reply_markup] = { inline_keyboard: [row] }
        end

        def inbound_from_message(msg, full_update)
          date = field(msg, :date)
          received = date.is_a?(Numeric) && !date.zero? ? Time.at(date).utc : Time.now.utc
          result = { from: sender_id(coalesce(field(msg, :from), field(msg, :chat))),
                     channel: 'telegram', payload: full_update, receivedAt: received }
          populate_telegram_message(result, msg)
        end

        def populate_telegram_message(result, msg)
          caption = string_field(msg, :caption)
          text = string_field(msg, :text) || caption
          result[:text] = text unless text.nil?
          attachments = extract_telegram_attachments(msg, caption)
          result[:attachments] = attachments unless attachments.empty?
          tid = field(msg, :message_thread_id)
          result[:thread_id] = tid.to_s if tid.is_a?(Numeric)
          result
        end

        def extract_telegram_attachments(msg, caption)
          [extract_photo(field(msg, :photo), caption), extract_document(field(msg, :document), caption)].compact
        end

        def extract_photo(photos, caption)
          return unless photos.is_a?(Array) && !photos.empty?

          largest = photos.last
          return unless largest.is_a?(Hash) && field(largest, :file_id).is_a?(String)

          filename = string_field(largest, :file_unique_id) || field(largest, :file_id)
          { filename:, contentType: 'image/jpeg', caption: present?(caption) ? caption : nil }.compact
        end

        def extract_document(doc, caption)
          return unless doc.is_a?(Hash)

          filename = non_empty_string(doc, :file_name)
          content_type = non_empty_string(doc, :mime_type)
          { filename:, contentType: content_type, caption: present?(caption) ? caption : nil }.compact
        end

        def string_field(hash, key)
          val = field(hash, key)
          val if val.is_a?(String)
        end

        def non_empty_string(hash, key)
          val = string_field(hash, key)
          val if present?(val)
        end

        def sender_id(value)
          id = field(value, :id)
          valid = value.is_a?(Hash) && id.is_a?(Integer) && id.abs <= MAX_SAFE_INTEGER
          raise TypeError, 'Telegram inbound payload has no valid sender id.' unless valid

          id.to_s
        end
      end
    end
  end
end
