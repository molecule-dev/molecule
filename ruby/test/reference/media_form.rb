# frozen_string_literal: true

# Inspect actual multipart wire data from Ruby providers.
module MediaForm
  def decode_form(body, content_type)
    boundary = content_type.split('boundary=').last
    body.split("--#{boundary}")[1...-1].map do |part|
      headers, data = part.delete_suffix("\r\n").split("\r\n\r\n", 2)
      name = headers[/name="([^"]+)"/, 1]
      filename = headers[/filename="([^"]+)"/, 1]
      filename ? [name, filename, headers[/Content-Type: (.+)/, 1], data.bytes] : [name, data]
    end
  end
end
