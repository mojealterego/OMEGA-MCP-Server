import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { allowedAgentEnvironment, validateGameDevAgentRoot, validateNewMathEngineRoot, FabricGateway } from "./fabric-gateway.js";
import { BoundedScheduler } from "../core/scheduler.js";
import { MemoryTelemetry } from "../core/telemetry.js";

const temporaryRoots: string[] = [];

async function createValidMathRepository() {
  const root = await mkdtemp(join(tmpdir(), "omega-new-math-engine-"));
  temporaryRoots.push(root);
  await mkdir(join(root, "releases", "v64"), { recursive: true });
  await mkdir(join(root, "releases", "v65"), { recursive: true });
  await mkdir(join(root, "src", "msc2020-00a05"), { recursive: true });
  await mkdir(join(root, "integrations", "omega-mcp"), { recursive: true });
  await writeFile(join(root, "README.md"), "# New Math Engine\n");
  await writeFile(join(root, "releases", "v64", "release.json"), JSON.stringify({
    version: 64, msc: "00A05", status: "PARTIAL_G1", full_gate_exit: 2
  }));
  await writeFile(join(root, "src", "msc2020-00a05", "v64_gate.json"), JSON.stringify({
    full_acceptance: false
  }));
  await writeFile(join(root, "releases", "v65", "EXECUTION_STATUS.md"),
    "Status: IN PROGRESS — NOT ACCEPTED\nThere is still no machine proof certificate.\n");
  for (const relative of [
    "src/msc2020-00a05/run_v65_checks.py",
    "src/msc2020-00a05/README.md",
    "src/msc2020-00a05/pra65_task_queue.py",
    "src/msc2020-00a05/pra65_machine_obligations.py",
    "integrations/omega-mcp/server.py"
  ]) {
    await writeFile(join(root, relative), "# fixture\n");
  }
  return root;
}

async function createValidPackage() {
  const root = await mkdtemp(join(tmpdir(), "omega-gamedev-agent-"));
  temporaryRoots.push(root);
  await mkdir(join(root, "runtime"), { recursive: true });
  await mkdir(join(root, "agents"), { recursive: true });
  await writeFile(join(root, "plugin.json"), JSON.stringify({
    name: "awesome-gamedev-agent",
    version: "1.1.0"
  }));
  await writeFile(join(root, "runtime", "server.py"), "def main():\n    return 0\n");
  await writeFile(join(root, "agents", "registry.json"), JSON.stringify({
    agents: Array.from({ length: 24 }, (_, index) => ({ id: "agent_" + String(index).padStart(2, "0") }))
  }));
  return root;
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe("GameDev Agent package binding", () => {
  it("accepts only a complete package with the expected identity and 24 valid roles", async () => {
    const root = await createValidPackage();
    await expect(validateGameDevAgentRoot(root)).resolves.toBe(root);
  });

  it("rejects a package with a different plugin identity", async () => {
    const root = await createValidPackage();
    await writeFile(join(root, "plugin.json"), JSON.stringify({ name: "other-plugin" }));
    await expect(validateGameDevAgentRoot(root)).rejects.toThrow(/identity/);
  });

  it("rejects a registry with a missing role", async () => {
    const root = await createValidPackage();
    await writeFile(join(root, "agents", "registry.json"), JSON.stringify({ agents: [{ id: "producer" }] }));
    await expect(validateGameDevAgentRoot(root)).rejects.toThrow(/role registry/);
  });

  it("rejects oversized metadata before JSON parsing", async () => {
    const root = await createValidPackage();
    await writeFile(join(root, "agents", "registry.json"), " ".repeat(256 * 1024 + 1));
    await expect(validateGameDevAgentRoot(root)).rejects.toThrow(/bounded regular file/);
  });

  it("rejects a symlinked runtime file that escapes the configured package root", async () => {
    const root = await createValidPackage();
    const outside = await mkdtemp(join(tmpdir(), "omega-outside-"));
    temporaryRoots.push(outside);
    const target = join(outside, "server.py");
    await writeFile(target, "pass\n");
    await rm(join(root, "runtime", "server.py"));
    await symlink(target, join(root, "runtime", "server.py"));
    await expect(validateGameDevAgentRoot(root)).rejects.toThrow(/outside its root/);
  });

  it("rejects relative, missing and oversized root values", async () => {
    await expect(validateGameDevAgentRoot(undefined)).rejects.toThrow(/absolute local path/);
    await expect(validateGameDevAgentRoot("relative/path")).rejects.toThrow(/absolute local path/);
    await expect(validateGameDevAgentRoot("/" + "x".repeat(2050))).rejects.toThrow(/absolute local path/);
  });
});

describe("New Math Engine repository binding", () => {
  it("accepts only the reviewed v64/v65 open-acceptance layout", async () => {
    const root = await createValidMathRepository();
    await expect(validateNewMathEngineRoot(root)).resolves.toBe(root);
  });

  it("rejects a repository that claims v64 full acceptance", async () => {
    const root = await createValidMathRepository();
    await writeFile(join(root, "src", "msc2020-00a05", "v64_gate.json"),
      JSON.stringify({ full_acceptance: true }));
    await expect(validateNewMathEngineRoot(root)).rejects.toThrow(/open-proof acceptance state/);
  });

  it("rejects a v65 ledger that no longer declares the open status", async () => {
    const root = await createValidMathRepository();
    await writeFile(join(root, "releases", "v65", "EXECUTION_STATUS.md"),
      "Status: ACCEPTED\nA machine proof certificate exists.\n");
    await expect(validateNewMathEngineRoot(root)).rejects.toThrow(/open-proof acceptance state/);
  });

  it("rejects required files that resolve outside the configured repository", async () => {
    const root = await createValidMathRepository();
    const outside = await mkdtemp(join(tmpdir(), "omega-math-outside-"));
    temporaryRoots.push(outside);
    const external = join(outside, "runner.py");
    await writeFile(external, "# external\n");
    await rm(join(root, "src", "msc2020-00a05", "run_v65_checks.py"));
    await symlink(external, join(root, "src", "msc2020-00a05", "run_v65_checks.py"));
    await expect(validateNewMathEngineRoot(root)).rejects.toThrow(/outside its root/);
  });

  it("rejects relative, missing and oversized repository roots", async () => {
    await expect(validateNewMathEngineRoot(undefined)).rejects.toThrow(/absolute local path/);
    await expect(validateNewMathEngineRoot("relative/path")).rejects.toThrow(/absolute local path/);
    await expect(validateNewMathEngineRoot("/" + "x".repeat(2050))).rejects.toThrow(/absolute local path/);
  });
});

describe("shared engine host project-pin routing", () => {
  it("uses a single project pin in the configured GameDev endpoint", () => {
    const endpoint = new URL("http://127.0.0.1:8080/p/0123abcd");
    expect(endpoint.pathname).toBe("/p/0123abcd");
  });

  it("does not accept an unpinned shared engine endpoint as a safe route", async () => {
    const module = await import("./fabric-catalog.js");
    expect(module.hasProjectPinnedMcpPath("http://127.0.0.1:8080/")).toBe(false);
    expect(module.hasProjectPinnedMcpPath("http://127.0.0.1:8080/p/invalid")).toBe(false);
  });

  it("requires the caller project identity to equal the shared host's configured pin", async () => {
    const gateway = new FabricGateway(
      new BoundedScheduler(1, 1),
      new MemoryTelemetry(),
      { OMEGA_GAMEDEV_MCP_URL: "http://127.0.0.1:8080/p/0123abcd" }
    );
    await expect(gateway.listTools("gamedev-shared")).rejects.toThrow(/projectId equal to the configured endpoint/);
    await expect(gateway.listTools("gamedev-shared", "deadbeef")).rejects.toThrow(/projectId equal to the configured endpoint/);
  });
});

describe("GameDev Agent environment boundary", () => {
  it("forwards only safe base values and explicitly allowlisted variables", () => {
    const env = allowedAgentEnvironment({
      PATH: "/usr/bin",
      HOME: "/home/test",
      DATABASE_PASSWORD: "must-not-cross",
      OPENAI_API_KEY: "explicitly-allowed-secret",
      OMEGA_GAMEDEV_AGENT_FORWARD_ENV: "OPENAI_API_KEY"
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/test");
    expect(env.OPENAI_API_KEY).toBe("explicitly-allowed-secret");
    expect(env.DATABASE_PASSWORD).toBeUndefined();
  });

  it("rejects malformed or duplicate environment allowlist names", () => {
    expect(() => allowedAgentEnvironment({
      OMEGA_GAMEDEV_AGENT_FORWARD_ENV: "TOKEN,token"
    })).toThrow(/allowlist is invalid/);
    expect(() => allowedAgentEnvironment({
      OMEGA_GAMEDEV_AGENT_FORWARD_ENV: "VALID,VALID"
    })).toThrow(/allowlist is invalid/);

    expect(() => allowedAgentEnvironment({
      NODE_OPTIONS: "--require attacker.js",
      OMEGA_GAMEDEV_AGENT_FORWARD_ENV: "NODE_OPTIONS"
    })).toThrow(/allowlist is invalid/);

    expect(() => allowedAgentEnvironment({
      PYTHONPATH: "/attacker",
      OMEGA_GAMEDEV_AGENT_FORWARD_ENV: "PYTHONPATH"
    })).toThrow(/allowlist is invalid/);
  });

  it("caps individual environment values and the allowlist size", () => {
    const result = allowedAgentEnvironment({
      PATH: "p".repeat(8193),
      API_KEY: "k".repeat(8193),
      OMEGA_GAMEDEV_AGENT_FORWARD_ENV: "API_KEY"
    });
    expect(result.PATH).toBeUndefined();
    expect(result.API_KEY).toBeUndefined();
    expect(() => allowedAgentEnvironment({
      OMEGA_GAMEDEV_AGENT_FORWARD_ENV: "A".repeat(2049)
    })).toThrow(/too long/);
  });
});
