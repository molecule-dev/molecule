package dev.molecule;

import java.sql.*;
import java.util.Properties;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

/** Keep standard SQL identifier quoting without changing the server's strict modes. */
final class MySqlSource extends DriverManagerDataSource {
  @Override
  protected Connection getConnectionFromDriver(Properties props) throws SQLException {
    Connection connection = super.getConnectionFromDriver(props);
    try (var s = connection.createStatement()) {
      s.execute("SET SESSION sql_mode=CONCAT_WS(',',NULLIF(@@SESSION.sql_mode,''),'ANSI_QUOTES')");
      return connection;
    } catch (SQLException ex) {
      try {
        connection.close();
      } catch (SQLException failure) {
        ex.addSuppressed(failure);
      }
      throw ex;
    }
  }
}
