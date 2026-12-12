import { describe, expect, test } from "bun:test";
import {
  BUILTIN_MODULES,
  CORE_VERSION,
  defaultProjectModules,
  enabledModules,
  isModuleEnabled,
  moduleOfTool,
  moduleSwitchProblems,
  satisfiesCoreRange,
} from "./modules.js";

describe("modules", () => {
  test("the six built-in modules load on this core", () => {
    expect(BUILTIN_MODULES.map((entry) => entry.id)).toEqual(["assets", "wiki", "previews", "memory", "github", "usage"]);
    for (const entry of BUILTIN_MODULES) expect(satisfiesCoreRange(CORE_VERSION, entry.core)).toBe(true);
  });

  test("defaults follow the specification: Memory and Usage on, the rest off", () => {
    expect(enabledModules(defaultProjectModules())).toEqual(["memory", "usage"]);
    expect(enabledModules(undefined)).toEqual(["memory", "usage"]);
    expect(isModuleEnabled({ assets: { enabled: true, settings: {} } }, "assets")).toBe(true);
  });

  test("core ranges", () => {
    expect(satisfiesCoreRange("0.3.0", ">=0.3.0 <0.4.0")).toBe(true);
    expect(satisfiesCoreRange("0.4.0", ">=0.3.0 <0.4.0")).toBe(false);
    expect(satisfiesCoreRange("0.2.9", ">=0.3.0")).toBe(false);
    expect(satisfiesCoreRange("1.2.3", "1.2.3")).toBe(true);
    expect(satisfiesCoreRange("1.2.3", "~1.2")).toBe(false);
  });

  test("tool prefixes name their module", () => {
    expect(moduleOfTool("memory_search")).toBe("memory");
    expect(moduleOfTool("usage_report")).toBe("usage");
    expect(moduleOfTool("write_status")).toBeNull();
  });

  test("no built-in module depends on another yet, so every switch is allowed", () => {
    for (const entry of BUILTIN_MODULES) {
      expect(moduleSwitchProblems(undefined, entry.id, true)).toEqual([]);
      expect(moduleSwitchProblems(undefined, entry.id, false)).toEqual([]);
    }
  });
});
