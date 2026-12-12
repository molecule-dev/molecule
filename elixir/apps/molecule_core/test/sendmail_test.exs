defmodule Molecule.SendmailTest do
  use ExUnit.Case
  alias Molecule.Email.Sendmail
  @tag :tmp_dir
  test "published Sendmail envelopes, MIME attachments, invalid recipients, disabled file access and local MTA failures",
       %{tmp_dir: tmp} do
    script = Path.join(tmp, "local")

    for mode <- [:ok, :missing, :failed] do
      case mode do
        :ok ->
          File.write!(
            script,
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$0.args\"\nif [ -e \"$0.mime\" ]; then timeout 3 cat >/dev/null; else timeout 3 cat > \"$0.mime\"; fi\n"
          )

          File.chmod!(script, 0o700)

        :missing ->
          File.rm!(script)

        :failed ->
          File.write!(script, "#!/bin/sh\ntimeout 3 cat >/dev/null\nexit 17\n")
          File.chmod!(script, 0o700)
      end

      {raw, 0} =
        System.cmd("node", [Path.expand("../../../reference/sendmail.mjs", __DIR__)],
          env: [{"SENDMAIL_PATH", script}]
        )

      rows = Jason.decode!(raw)
      assert length(rows) == 3

      for row <- rows do
        msg = Jason.decode!(Jason.encode!(row["message"]), keys: :atoms)

        if expected = row["value"] do
          args = File.read!(script <> ".args")
          mime = File.read!(script <> ".mime")
          File.rm!(script <> ".args")
          File.rm!(script <> ".mime")
          assert {:ok, actual} = Sendmail.deliver([path: script], msg)
          assert actual.accepted == expected["accepted"]
          assert actual.rejected == expected["rejected"]
          assert actual.response == expected["response"]
          assert actual.messageId =~ ~r/^<.+@example.test>$/
          assert File.read!(script <> ".args") == args

          for text <- [mime, File.read!(script <> ".mime")] do
            assert text =~ ~r/^Subject: =\?UTF-8\?/mi
            assert text =~ ~r/^Content-Type: multipart\/mixed;/mi
            assert text =~ "Welcome aboard!"
            assert text =~ "<p>Welcome aboard!</p>"
            assert text =~ "report.csv"
            assert text =~ Base.encode64("city,value\nParis,3\n")
          end

          assert mime =~ "Bcc: hidden@example.test"
          refute File.read!(script <> ".mime") =~ "hidden@example.test"
        else
          assert {:error, e} = Sendmail.deliver([path: script], msg)
          assert e.message == row["error"]["message"]
          assert e.code == row["error"]["code"]
        end
      end
    end
  end
end
