# frozen_string_literal: true

module Molecule
  module Providers
    module Decisions
      # Reject unsupported inputs locally before transferring state or images.
      module Limits
        IMAGE_TYPES = %w[image/png image/jpeg image/webp].freeze
        TEXT_ONLY = 'reads text only, so `images` is not supported. Bond @molecule/api-ai-decisions-intern-decision ' \
                    'or @molecule/api-ai-decisions-llm (over a vision model) to ask about images.'
        MISSING_KEY = 'ai-decisions-jev: TYPESAFE_API_KEY is not set. Create a key at typesafe.ai, ' \
                      'or bond @molecule/api-ai-decisions-laya to self-host.'

        private

        def validate(input, images)
          questions = input[:questions]
          raise 'ai-decisions: decide() requires a `state`' if input[:state].nil?
          raise 'ai-decisions: decide() requires at least one question' if !questions || questions.empty?

          validate_images_for_text(images, input)
          validate_questions(questions)
          validate_images(images) unless images.empty?
        end

        def reject_input(message)
          raise "ai-decisions-#{name}: #{message}"
        end

        def validate_images_for_text(images, _input)
          reject_input("#{@label} #{TEXT_ONLY}") if !images.empty? && %w[jev kev laya].include?(name)
          raise MISSING_KEY if name == 'jev' && @key.to_s.empty?
        end

        def validate_questions(questions)
          return unless @max

          if intern? && questions.length > 16
            reject_input("#{questions.length} questions passed; Intern-Decision answers at most 16 per request. " \
                         'Split them across calls.')
          end
          questions.each do |id, item|
            next unless limited?(item[:type])

            validate_count(id, item[:type], (item[:criteria] || []).size)
          end
        end

        def limited?(type) = type != 'yesNo' && (intern? || %w[score choice].include?(type))

        def range_for(score) = score && name == 'jeff' ? [2, 10] : [1, @max]

        def validate_count(id, type, count)
          score = type == 'score' && !intern?
          min, max = range_for(score)
          return if count.between?(min, max)

          unit = score ? 'score levels' : 'options'
          message = %(question "#{id}" has #{count} #{unit}; #{@label} answers #{min}–#{max}.)
          message += ' Shortlist the options first, or split the question.' unless score || intern?
          reject_input(message)
        end

        def validate_images(images)
          max, service = intern? ? [8, 'the service'] : [4, 'jeff-serve']
          reject_input("#{images.length} images passed; #{service} accepts at most #{max}.") if images.length > max
          validate_media(images)
        end

        def validate_media(images)
          types = intern? ? IMAGE_TYPES + ['image/gif'] : IMAGE_TYPES
          total = images.sum do |image|
            mime = image[:mimeType]
            reject_input(%(image type "#{mime}" is not supported; use #{types.join(', ')}.)) unless types.include?(mime)
            intern? ? check_size(image[:data]) : 0
          end
          return unless total > 32 << 20

          reject_input("images total #{total} bytes; the service accepts at most 32 MB per request.")
        end

        def check_size(data)
          clean = data.gsub(/\s+/, '')
          bytes = (clean.length * 3 / 4) - clean[/={1,2}\z/].to_s.length
          reject_input("each image must be 1 byte to 12 MB (got #{bytes} bytes).") unless bytes.between?(1, 12 << 20)
          bytes
        end
      end
    end
  end
end
