defmodule Molecule.TwoFactor.TOTP do
  @moduledoc "RFC 6238 with six-digit SHA-1 codes and a caller-persisted replay cursor."
  @behaviour Molecule.TwoFactor

  @impl true
  def generate_secret(_), do: :crypto.strong_rand_bytes(20) |> Base.encode32(padding: false)

  @impl true
  def get_urls(_, params) do
    fields = Map.new(params, fn {k, v} -> {to_string(k), v} end)
    issuer = encode(Map.fetch!(fields, "service"))
    label = encode(Map.fetch!(fields, "username"))
    secret = encode(Map.fetch!(fields, "secret"))
    uri = "otpauth://totp/#{issuer}:#{label}?secret=#{secret}&issuer=#{issuer}"
    image = uri |> EQRCode.encode(:m) |> EQRCode.png() |> Base.encode64()
    %{keyUrl: uri, QRImageUrl: "data:image/png;base64," <> image}
  end

  defp encode(value), do: URI.encode(value, fn c -> URI.char_unreserved?(c) or c in ~c"!'()*" end)

  @impl true
  def verify(opts, params) do
    fields = Map.new(params, fn {k, v} -> {to_string(k), v} end)
    token = fields["token"]
    code = if is_binary(token), do: String.replace(token, ~r/[\s\x{FEFF}]+/u, ""), else: ""

    if Regex.match?(~r/^[0-9]{6}$/, code) do
      now = Keyword.get_lazy(opts, :clock, fn -> &System.os_time/1 end).(:second)

      check(
        decode(fields["secret"]),
        code,
        now,
        fields["epochTolerance"] || [60, 30],
        fields["afterTimeStep"]
      )
    else
      %{valid: false, reason: "format"}
    end
  end

  defp decode(s) when s in [nil, ""], do: corrupted("is missing")

  defp decode(s) do
    case Base.decode32(s, case: :mixed, padding: false) do
      :error ->
        corrupted("is not valid base32")

      {:ok, key} when byte_size(key) < 10 ->
        corrupted("is too short (minimum 10 bytes / 16 base32 characters)")

      {:ok, key} when byte_size(key) > 64 ->
        corrupted("exceeds the maximum supported length")

      {:ok, key} ->
        key
    end
  end

  defp corrupted(reason),
    do:
      raise(ArgumentError, "Stored 2FA secret #{reason} — the record is corrupted; re-run setup.")

  defp check(key, code, now, [past, future], cursor) do
    if past < 0 or future < 0,
      do: raise(ArgumentError, "Epoch tolerance cannot contain negative values")

    if past + future > 2940,
      do:
        raise(
          ArgumentError,
          "Epoch tolerance must not exceed 2940 seconds, got #{past + future}. Large tolerances can cause performance issues."
        )

    steps = max(0, floor((now - past) / 30))..floor((now + future) / 30)
    matches = Enum.filter(steps, fn step -> :crypto.hash_equals(code, generate(key, step)) end)

    after_step =
      if is_number(cursor) and cursor >= 0 and trunc(cursor) == cursor, do: cursor, else: -1

    case Enum.find(matches, &(&1 > after_step)) do
      nil when matches == [] -> %{valid: false}
      nil -> %{valid: false, reason: "replay"}
      step -> %{valid: true, timeStep: step}
    end
  end

  defp generate(key, step) do
    hash = :crypto.mac(:hmac, :sha, key, <<step::64>>)
    offset = rem(:binary.last(hash), 16)
    <<_::binary-size(offset), _::1, value::31, _::binary>> = hash
    value |> rem(1_000_000) |> Integer.to_string() |> String.pad_leading(6, "0")
  end
end
