# frozen_string_literal: true

module Molecule
  module Providers
    # Encode generic image blocks at the transport boundary without mutating conversation history.
    module ChatContent
      module_function

      def encode(messages, native: false)
        messages.map do |message|
          content = message[:content]
          next message unless content.is_a?(Array)

          message.merge(content: content.map { |item| block(item, native) })
        end
      end

      def block(item, native)
        if native && %w[image document].include?(item[:type])
          return { type: item[:type], source: { type: 'base64', media_type: item[:mediaType], data: item[:data] } }
        end
        return item unless item[:type] == 'image'

        { type: 'image_url', image_url: { url: "data:#{item[:mediaType]};base64,#{item[:data]}" } }
      end
    end
  end
end
