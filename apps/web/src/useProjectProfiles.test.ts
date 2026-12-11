import { expect, test } from "bun:test";
import { nextProfileId } from "./useProjectProfiles.js";

test("profile ids are slugs that never collide", () => {
  expect(nextProfileId("Client Work", ["personal"])).toBe("client-work");
  expect(nextProfileId("Client Work", ["client-work", "client-work-2"])).toBe("client-work-3");
  expect(nextProfileId("!!!", [])).toBe("profile");
});
