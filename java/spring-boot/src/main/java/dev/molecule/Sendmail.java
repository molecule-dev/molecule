package dev.molecule;

import static java.nio.charset.StandardCharsets.ISO_8859_1;

import dev.molecule.Emails.*;
import jakarta.mail.*;
import java.io.*;
import java.nio.file.*;
import java.util.*;
import java.util.concurrent.*;

/** Deliver MIME over stdin. The executable path must be trusted application configuration. */
public final class Sendmail implements Emails.Transport {
  private final Path executable;

  public Sendmail(String path) {
    executable = Path.of(path == null || path.isBlank() ? "/usr/sbin/sendmail" : path);
    if (!executable.isAbsolute())
      throw new IllegalArgumentException("Expected an absolute sendmail path");
  }

  @Override
  public Emails.Result sendMail(Emails.Message m) throws IOException {
    var mime = EmailMime.compose(m);
    var accepted = mime.recipients();
    var id = mime.messageId();
    var args = new ArrayList<>(List.of(executable.toString(), "-i", "-f", m.from().address()));
    args.addAll(accepted);
    var builder =
        new ProcessBuilder(args)
            .redirectOutput(ProcessBuilder.Redirect.DISCARD)
            .redirectError(ProcessBuilder.Redirect.DISCARD);
    builder.environment().clear();
    builder.environment().put("PATH", "/usr/bin:/bin");
    Process child;
    try {
      child = builder.start();
    } catch (IOException e) {
      if (Files.notExists(executable))
        throw new IOException("Sendmail could not be started (ENOENT).");
      if (!Files.isExecutable(executable))
        throw new IOException("Sendmail could not be started (EACCES).");
      throw new IOException("Sendmail could not queue the message.");
    }
    try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
      var written =
          executor.submit(
              () -> {
                try (var out = child.getOutputStream()) {
                  out.write(
                      new String(mime.content(), ISO_8859_1)
                          .replace("\r\n", "\n")
                          .getBytes(ISO_8859_1));
                }
                return true;
              });
      try {
        if (!child.waitFor(30, TimeUnit.SECONDS))
          throw new IOException("Sendmail could not queue the message.");
        if (child.exitValue() != 0)
          throw new IOException("Sendmail exited with status " + child.exitValue() + ".");
        written.get(1, TimeUnit.SECONDS);
      } catch (InterruptedException stopped) {
        Thread.currentThread().interrupt();
        throw new IOException("Sendmail could not queue the message.");
      } catch (ExecutionException | TimeoutException ex) {
        throw new IOException("Sendmail exited before the message was written.");
      } finally {
        if (child.isAlive()) child.destroyForcibly();
      }
    }
    return new Emails.Result(List.copyOf(accepted), List.of(), id, "Messages queued for delivery");
  }
}
