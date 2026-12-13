defmodule Molecule.QrCodeTest do
  use ExUnit.Case, async: true
  alias Molecule.QrCode

  test "published QR code SVG, PNG, dataUrl, color parsing and HTTP handler contracts" do
    script = Path.expand("../../../reference/qr_code.mjs", __DIR__)
    {raw, 0} = System.cmd("node", [script])
    ref = Jason.decode!(raw)

    svg =
      QrCode.generate_qr_code("https://molecule.dev/test", %{
        size: 220,
        margin: 3,
        fgColor: "#112233",
        bgColor: "#fafafa"
      })

    assert String.starts_with?(
             svg,
             ~s(<svg xmlns="http://www.w3.org/2000/svg" width="220" height="220")
           ) == ref["svgHasHeader"]

    assert String.contains?(svg, ~s(fill="#112233"))
    assert String.contains?(svg, ~s(fill="#fafafa"))

    data_url = QrCode.generate_qr_code("TICKET-99", %{format: "dataUrl", errorCorrection: "H"})
    assert String.starts_with?(data_url, "data:image/svg+xml;base64,") == ref["dataUrlPrefix"]

    png =
      QrCode.generate_qr_code("https://molecule.dev/qr", %{
        format: "png",
        size: 256,
        errorCorrection: "Q"
      })

    decoded = decode_png(script, png)
    assert decoded == ref["pngDecoded"]

    for {hex, [r, g, b]} <- Enum.zip(["#000", "#12ab34", "abc"], ref["colors"]) do
      assert QrCode.parse_color(hex) == {r, g, b}
    end

    err_fns = [
      fn -> QrCode.generate_qr_code("") end,
      fn -> QrCode.generate_qr_code("x", %{margin: -1}) end,
      fn -> QrCode.generate_qr_code("x", %{format: "gif"}) end,
      fn -> QrCode.parse_color("not-a-color") end
    ]

    for {fun, expected_msg} <- Enum.zip(err_fns, ref["errors"]) do
      assert_raise ArgumentError, expected_msg, fun
    end

    handler_inputs = [
      {%{}, %{params: %{value: ""}, query: %{}}},
      {%{validate: fn _ -> raise "Forbidden value" end}, %{params: %{value: "abc"}, query: %{}}},
      {%{}, %{params: %{value: "abc"}, query: %{"format" => "bmp"}}},
      {%{maxSize: 512}, %{params: %{value: "abc"}, query: %{"size" => "600"}}},
      {%{}, %{params: %{value: "abc"}, query: %{"size" => "-5"}}},
      {%{}, %{params: %{value: "abc"}, query: %{"errorCorrection" => "Z"}}},
      {%{}, %{params: %{value: "abc"}, query: %{"margin" => "-1"}}},
      {%{}, %{params: %{value: "hello%2Fworld"}, query: %{"format" => "png", "size" => "180"}}},
      {%{}, %{params: %{value: "hello"}, query: %{"format" => "dataUrl"}}},
      {%{},
       %{
         params: %{value: "hello"},
         query: %{"format" => "svg", "fgColor" => "#123", "bgColor" => "#fff"}
       }}
    ]

    for {{opts, req}, expected} <- Enum.zip(handler_inputs, ref["handlerCases"]) do
      actual = QrCode.handle_request(req, opts)
      assert actual.status == expected["status"]
      assert actual[:json] == expected["json"]

      if expected["decoded"] do
        assert actual.headers["Content-Type"] == expected["headers"]["Content-Type"]
        assert decode_png(script, actual.buffer) == expected["decoded"]
      end

      if expected["text"] do
        assert actual.headers == expected["headers"]
        assert is_binary(actual.text)
      end
    end
  end

  defp decode_png(script, png) do
    tmp = Path.join(System.tmp_dir!(), "qr-#{System.unique_integer([:positive])}.png")
    File.write!(tmp, png)

    try do
      {out, 0} =
        System.cmd("sh", ["-c", ~s(node "$1" decode-png < "$2"), "--", script, tmp])

      Jason.decode!(out)
    after
      File.rm(tmp)
    end
  end
end
