package dev.molecule;

import com.fasterxml.jackson.core.JsonGenerator;
import com.fasterxml.jackson.databind.*;
import java.io.IOException;

/** Number serialization for provider records that use JavaScript's single numeric type. */
public final class JsonNumber extends JsonSerializer<Double> {
  @Override
  public void serialize(Double value, JsonGenerator output, SerializerProvider serializers)
      throws IOException {
    if (!Double.isFinite(value)) output.writeNull();
    else if (Math.abs(value) < 1e21 && value == Math.rint(value))
      output.writeNumber(MarketHttp.number(value));
    else output.writeNumber(value);
  }
}
