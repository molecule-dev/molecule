package dev.molecule;

import java.io.IOException;
import java.net.URI;
import java.util.*;
import java.util.function.Function;
import software.amazon.awssdk.auth.credentials.*;
import software.amazon.awssdk.core.SdkBytes;
import software.amazon.awssdk.core.exception.SdkClientException;
import software.amazon.awssdk.http.urlconnection.UrlConnectionHttpClient;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.sesv2.SesV2Client;
import software.amazon.awssdk.services.sesv2.model.*;

public final class SesEmail implements Emails.Transport, AutoCloseable {
  private final String region;
  private final SesV2Client client;

  public SesEmail(Function<String, String> setting) {
    this(setting, null);
  }

  public SesEmail(Function<String, String> setting, AwsCredentialsProvider credentials) {
    var selected = setting.apply("AWS_SES_REGION");
    this.region = selected == null || selected.isBlank() ? "us-east-1" : selected;
    var builder =
        SesV2Client.builder()
            .region(Region.of(region))
            .httpClientBuilder(UrlConnectionHttpClient.builder());
    var base = setting.apply("AWS_SES_ENDPOINT");
    if (base != null && !base.isBlank()) {
      var uri = URI.create(base);
      if (uri.getHost() == null
          || uri.getRawUserInfo() != null
          || uri.getQuery() != null
          || uri.getFragment() != null
          || !("https".equals(uri.getScheme())
              || "http".equals(uri.getScheme())
                  && Set.of("127.0.0.1", "[::1]").contains(uri.getHost())))
        throw new IllegalArgumentException("Invalid AWS SES endpoint");
      builder.endpointOverride(uri);
    }
    if (credentials != null) builder.credentialsProvider(credentials);
    client = builder.build();
  }

  public void close() {
    client.close();
  }

  @Override
  public Emails.Result sendMail(Emails.Message message) throws IOException {
    var mime = EmailMime.compose(message);
    try {
      var result =
          client.sendEmail(
              SendEmailRequest.builder()
                  .fromEmailAddress(mime.from())
                  .destination(Destination.builder().toAddresses(mime.recipients()).build())
                  .content(
                      EmailContent.builder()
                          .raw(
                              RawMessage.builder()
                                  .data(SdkBytes.fromByteArray(mime.content()))
                                  .build())
                          .build())
                  .build());
      String id = result.messageId();
      if (id == null || id.isEmpty())
        throw new IOException("AWS SES email response did not contain a message ID.");
      String messageId =
          "<"
              + id
              + (id.contains("@")
                  ? ""
                  : "@" + (region.equals("us-east-1") ? "email" : region) + ".amazonses.com")
              + ">";
      return new Emails.Result(mime.recipients(), List.of(), messageId, id);
    } catch (SesV2Exception failure) {
      throw new IOException("AWS SES email request returned HTTP " + failure.statusCode() + ".");
    } catch (SdkClientException failure) {
      if (Objects.toString(failure.getMessage(), "").contains("Unable to load credentials"))
        throw new IOException("AWS SES credentials are required for email delivery.");
      throw new IOException("AWS SES email request failed.");
    }
  }
}
