# frozen_string_literal: true

module Molecule
  # The public schema rejects invalid lengths before deduplicating tags.
  class ArticleInput
    attr_reader :errors, :attrs, :preserve

    def initialize(body, create:)
      @body = body
      @errors = []
      @attrs = {}
      string('title', 300, create)
      string('description', 1000, false)
      string('body', 200_000, create)
      options(body, create)
    end

    def options(body, create)
      tags(body['tagList']) if body.key?('tagList')
      status(body['status']) if body.key?('status')
      preserve_slug(body['preserveSlug']) if !create && body.key?('preserveSlug')
      metadata(body['metadata']) if body.key?('metadata')
    end

    private

    def length(value) = value.encode('UTF-16LE').bytesize / 2

    def string(key, maximum, required)
      return unless required || @body.key?(key)

      value = @body[key]
      return invalid(key, 'string', value) unless value.is_a?(String)

      @attrs[key.to_sym] = checked(key, value, maximum, key != 'description')
    end

    def checked(key, value, maximum, trim)
      value = value.strip if trim
      @errors << "#{key}: Too small: expected string to have >=1 characters" if trim && value.empty?
      @errors << "#{key}: Too big: expected string to have <=#{maximum} characters" if length(value) > maximum
      value
    end

    def tags(list)
      return invalid('tagList', 'array', list) unless list.is_a?(Array)

      @attrs[:tag_list] = list.each_with_index.map do |tag, index|
        key = "tagList.#{index}"
        tag.is_a?(String) ? checked(key, tag, 50, true) : invalid(key, 'string', tag)
      end.uniq
      @errors << 'tagList: Too big: expected array to have <=20 items' if list.length > 20
    end

    def invalid(key, type, value)
      actual = @body.key?(key) || key.include?('.') ? type_of(value) : 'undefined'
      @errors << "#{key}: Invalid input: expected #{type}, received #{actual}"
    end

    def type_of(value)
      case value
      when nil then 'null'
      when Array then 'array'
      when Numeric then 'number'
      when Hash then 'object'
      when String then 'string'
      else 'boolean'
      end
    end

    def status(value)
      @errors << 'status: Invalid option: expected one of "draft"|"published"' unless %w[draft
                                                                                         published].include?(value)
      @attrs[:status] = value
    end

    def preserve_slug(value)
      @errors << 'preserveSlug: Invalid input' unless [true, false, 'published'].include?(value)
      @preserve = value
    end

    def metadata(value)
      return invalid('metadata', 'record', value) unless value.is_a?(Hash)

      @errors << 'metadata: metadata must be at most 16 KB serialized' if length(JSON.generate(value)) > 16_384
      @attrs[:metadata] = value
    end
  end
end
