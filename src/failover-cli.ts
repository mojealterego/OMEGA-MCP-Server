import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createCredentialFailoverCertificate } from "./http/failover.js";

function argumentsMap(argv: readonly string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (key === undefined || !key.startsWith("--") || value === undefined || value.startsWith("--")) {
      throw new Error("Arguments must be supplied as --name value pairs");
    }
    const normalized = key.slice(2);
    if (values.has(normalized)) throw new Error("Duplicate argument: " + key);
    values.set(normalized, value);
  }
  return values;
}

function required(values: Map<string, string>, name: string): string {
  const value = values.get(name);
  if (value === undefined || value.trim() === "") throw new Error("Missing required argument --" + name);
  return value.trim();
}

function integer(values: Map<string, string>, name: string): number {
  const raw = required(values, name);
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new Error("Argument --" + name + " must be a non-negative integer");
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) throw new Error("Argument --" + name + " is outside the safe integer range");
  return parsed;
}

try {
  const keyPath = process.env.OMEGA_CREDENTIAL_FAILOVER_PRIVATE_KEY_PATH ?? "";
  if (keyPath.trim() === "" || keyPath.length > 4096) {
    throw new Error("Set OMEGA_CREDENTIAL_FAILOVER_PRIVATE_KEY_PATH to a protected offline Ed25519 private-key file");
  }
  const keyHandle = await open(keyPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let privateKeyPem: string;
  try {
    const keyStat = await keyHandle.stat();
    if (!keyStat.isFile() || (keyStat.mode & 0o077) !== 0 || keyStat.size > 16 * 1024) {
      throw new Error("Failover private-key file must be a regular file, mode 0600 or stricter, at most 16 KiB");
    }
    privateKeyPem = await keyHandle.readFile("utf8");
  } finally {
    await keyHandle.close();
  }
  const args = argumentsMap(process.argv.slice(2));
  const allowed = new Set([
    "cluster", "previous-authority", "new-authority",
    "previous-epoch", "new-epoch", "generation"
  ]);
  if ([...args.keys()].some(key => !allowed.has(key)) || args.size !== allowed.size) {
    throw new Error("Required arguments: --cluster --previous-authority --new-authority --previous-epoch --new-epoch --generation");
  }
  const certificate = createCredentialFailoverCertificate({
    clusterId: required(args, "cluster"),
    previousAuthorityNodeId: required(args, "previous-authority"),
    newAuthorityNodeId: required(args, "new-authority"),
    previousEpoch: integer(args, "previous-epoch"),
    newEpoch: integer(args, "new-epoch"),
    promotedGeneration: integer(args, "generation")
  }, privateKeyPem);
  process.stdout.write(JSON.stringify(certificate, null, 2) + "\n");
} catch (error) {
  const message = error instanceof Error ? error.message : "Invalid failover signing request";
  process.stderr.write("OMEGA failover certificate not created: " + message + "\n");
  process.exitCode = 1;
}
