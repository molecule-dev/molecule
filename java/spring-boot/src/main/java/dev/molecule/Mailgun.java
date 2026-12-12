package dev.molecule;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Emails.*;
import dev.molecule.Emails.Address;
import jakarta.mail.internet.InternetAddress;
import java.io.*;
import java.util.*;
import java.util.function.Function;
import okhttp3.*;

public final class Mailgun implements Emails.Transport {
  private static final ObjectMapper JSON = new ObjectMapper();
  private final Function<String, String> setting;

  public Mailgun(Function<String, String> setting) {
    this.setting = setting;
  }

  private static String header(String s) throws IOException {
    if (s == null || s.contains("\r") || s.contains("\n"))
      throw new IOException("Email addresses must fit on one line");
    return s;
  }

  private static String display(Address a) throws IOException {
    if (a == null) throw new IOException("Missing email address");
    return a.name() == null || a.name().isBlank()
        ? header(a.address())
        : new InternetAddress(header(a.address()), header(a.name()), "UTF-8").toString();
  }

  private static void recipients(
      MultipartBody.Builder form, String key, List<Address> values, List<String> envelope)
      throws IOException {
    if (values == null || values.isEmpty()) return;
    var joined = new StringJoiner(",");
    for (var item : values) {
      joined.add(display(item));
      envelope.add(item.address());
    }
    form.addFormDataPart(key, joined.toString());
  }

  private String required(String key) throws IOException {
    var value = setting.apply(key);
    if (value == null || value.isBlank()) throw new IOException("Missing " + key);
    return value;
  }

  @Override
  public Result sendMail(Message m) throws IOException {
    if (m.subject().contains("\r") || m.subject().contains("\n"))
      throw new IOException("Email subjects must fit on one line");
    var domain = required("MAILGUN_DOMAIN");
    var token = required("MAILGUN_API_KEY");
    if (!domain.matches("[A-Za-z0-9][A-Za-z0-9.-]*"))
      throw new IOException("Invalid Mailgun domain");
    boolean sandbox =
        "true".equals(setting.apply("MAILGUN_TEST_MODE"))
            || domain.matches("(?i)sandbox.*\\.mailgun\\.org");
    var host = setting.apply("MAILGUN_API_HOST");
    if (host == null || host.isBlank()) host = "api.mailgun.net";
    var url = HttpUrl.parse(host.contains("://") ? host : "https://" + host);
    if (url == null
        || !url.username().isEmpty()
        || !url.password().isEmpty()
        || url.query() != null
        || url.fragment() != null
        || !url.isHttps() && !Set.of("127.0.0.1", "::1").contains(url.host()))
      throw new IOException("Invalid Mailgun endpoint");
    var form = new MultipartBody.Builder().setType(MultipartBody.FORM);
    form.addFormDataPart("from", display(m.from()));
    var envelope = new ArrayList<String>();
    recipients(form, "to", m.to(), envelope);
    recipients(form, "cc", m.cc(), envelope);
    recipients(form, "bcc", m.bcc(), envelope);
    if (m.replyTo() != null) form.addFormDataPart("h:Reply-To", display(m.replyTo()));
    form.addFormDataPart("subject", m.subject());
    if (m.text() != null) form.addFormDataPart("text", m.text());
    if (m.html() != null) form.addFormDataPart("html", m.html());
    if (sandbox) form.addFormDataPart("o:testmode", "yes");
    if (m.attachments() != null)
      for (var a : m.attachments()) {
        boolean inline = a.cid() != null && !a.cid().isEmpty();
        var type =
            MediaType.get(header(Objects.toString(a.contentType(), "application/octet-stream")));
        form.addFormDataPart(
            inline ? "inline" : "attachment",
            header(inline ? a.cid() : a.filename()),
            RequestBody.create(a.content().readAllBytes(), type));
      }
    var request =
        new Request.Builder()
            .url(
                url.newBuilder()
                    .addPathSegment("v3")
                    .addPathSegment(domain)
                    .addPathSegment("messages")
                    .build())
            .header("Authorization", Credentials.basic("api", token))
            .post(form.build())
            .build();
    int timeout = 10000;
    var raw = setting.apply("MAILGUN_TIMEOUT_MS");
    if (raw != null)
      try {
        int value = Integer.parseInt(raw);
        if (value > 0) timeout = value;
      } catch (NumberFormatException ignored) {
        /* Invalid timeout uses the default. */
      }
    var client =
        new OkHttpClient.Builder()
            .callTimeout(java.time.Duration.ofMillis(timeout))
            .followRedirects(false)
            .followSslRedirects(false)
            .retryOnConnectionFailure(false)
            .build();
    try (var response = client.newCall(request).execute()) {
      byte[] rawBody =
          response.body() == null ? new byte[0] : response.body().byteStream().readNBytes(1048576);
      if (!response.isSuccessful()) {
        String details = new String(rawBody, java.nio.charset.StandardCharsets.UTF_8);
        if (sandbox
            && response.code() == 403
            && details.toLowerCase(Locale.ROOT).contains("sandbox"))
          return new Result(
              List.copyOf(envelope),
              List.of(),
              "<sandbox-" + UUID.randomUUID() + "@" + domain + ">",
              "sandbox-test-mode");
        throw new IOException("Mailgun returned HTTP " + response.code());
      }
      var data = JSON.readTree(rawBody);
      return new Result(
          List.copyOf(envelope),
          List.of(),
          data.path("id").textValue(),
          data.path("message").textValue());
    }
  }
}
