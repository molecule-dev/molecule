defmodule Molecule.TOTPTest do
  use ExUnit.Case
  alias Molecule.TwoFactor
  alias Molecule.TwoFactor.TOTP
  @script Path.expand("../../../reference/totp.mjs", __DIR__)
  test "published otplib enrollment, QR decoding, tolerance, format and replay contracts" do
    on_exit(fn -> Molecule.Bond.unbond_all("two-factor") end)
    TwoFactor.set_provider(TOTP)
    assert <<_::160>> = Base.decode32!(TwoFactor.generate_secret())
    refute TwoFactor.generate_secret() == TwoFactor.generate_secret()
    {raw, 0} = System.cmd("node", [@script])
    ref = Jason.decode!(raw)
    uri = TwoFactor.get_urls(ref["fields"])
    assert uri.keyUrl == ref["keyUrl"]
    {decoded, 0} = System.cmd("node", [@script, "decode", uri."QRImageUrl"])
    assert String.trim(decoded) == uri.keyUrl
    assert length(ref["rows"]) == 386

    for [epoch, input, expected] <- ref["rows"] do
      TwoFactor.set_provider(TOTP, clock: fn :second -> epoch end)

      if expected["error"] do
        assert_raise ArgumentError, expected["error"], fn -> TwoFactor.verify(input) end
      else
        assert Jason.decode!(Jason.encode!(TwoFactor.verify(input))) == expected
      end
    end
  end
end
