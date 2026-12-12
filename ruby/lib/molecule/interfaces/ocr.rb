# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # Provider selection for @molecule/api-ocr.
  module Ocr
    extend Interface

    configure_interface 'ocr',
                        missing: 'OCR provider not configured. Bond an ocr provider first ' \
                                 '(e.g. @molecule/api-ocr-llm).'
  end
end
