package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Permissions.Permission;
import java.util.*;
import org.junit.jupiter.api.Test;

class PermissionsTest {
  @Test
  void scopedRoles() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/permissions.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper =
        new ObjectMapper()
            .setSerializationInclusion(
                com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL);
    var expected = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var api = new Permissions(new BondRegistry());
    List<Object> out = new ArrayList<>();
    out.add(api.hasProvider());
    out.add(assertThrows(IllegalStateException.class, api::getProvider).getMessage());
    for (boolean wildcards : new boolean[] {true, false}) {
      var provider = new CustomPermissions(wildcards);
      api.setProvider(provider);
      out.add(api.hasProvider());
      out.add(api.getProvider() == provider);
      for (String scope : List.of("org", "org", "other")) api.assign("u", "author", scope);
      out.add(api.getRoles("u"));
      out.add(api.can("u", "edit", "article", Map.of("scope", "org", "own", true)));
      var role =
          api.createRole(
              "author",
              "Author",
              List.of(new Permission("p", "edit", "article", Map.of("own", true))));
      out.add(role);
      out.add(api.getRoles("u"));
      for (var context :
          Arrays.<Map<String, ?>>asList(
              null,
              Map.of(),
              Map.of("scope", "wrong", "own", true),
              Map.of("scope", "org"),
              Map.of("scope", "org", "own", 1),
              Map.of("scope", "org", "own", true))) {
        out.add(api.can("u", "edit", "article", context));
        out.add(api.can("u", "edit", "other", context));
        out.add(api.can("u", "delete", "article", context));
      }
      api.revoke("u", "author", "other");
      api.addPermission("author", new Permission("all", "*", "*", null));
      out.add(api.getPermissions("author"));
      out.add(api.getRoles("u"));
      out.add(api.can("u", "read", "book", Map.of("scope", "org")));
      api.removePermission("author", "all");
      out.add(api.can("u", "read", "book", Map.of("scope", "org")));
      out.add(api.getPermissions("author"));
      api.assign("b", "author", null);
      api.deleteRole(role.id());
      out.add(api.getRoles("u"));
      out.add(api.getRoles("b"));
      out.add(api.getPermissions("author"));
    }
    assertEquals(expected, mapper.valueToTree(out));
  }
}
