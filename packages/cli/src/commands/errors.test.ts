import { describe, expect, test } from "bun:test";
import { errorLines } from "./errors.js";

const plain = (lines: string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));

describe("errorLines", () => {
  test("message first, then next step, details, reference, and the code with its category last", () => {
    const { message, extra } = errorLines({
      error: "Something went wrong on the server.",
      code: "INTERNAL_ERROR",
      hint: "Try again.",
      details: ["one"],
      reference: "err_abc23456",
    }, 500, "Request failed");
    expect(message).toBe("Something went wrong on the server.");
    expect(plain(extra)).toEqual(["Try again.", "· one", "reference err_abc23456", "INTERNAL_ERROR · internal"]);
  });

  test("a body that is not the envelope falls back on the status", () => {
    const { message, extra } = errorLines("<html>Bad Gateway</html>", 502, "The host refused the request");
    expect(message).toBe("The host refused the request (HTTP 502).");
    expect(extra).toEqual([]);
  });
});
