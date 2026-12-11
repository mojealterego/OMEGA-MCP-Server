import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { toNodeHandler } from "@modelcontextprotocol/node";

describe("MCP Node adapter request bounds", () => {
  it("rejects a streamed body above the configured limit before invoking the handler", async () => {
    let handlerCalls = 0;
    const nodeHandler = toNodeHandler({
      fetch: async () => {
        handlerCalls += 1;
        return new Response("ok", { status: 200 });
      }
    }, { maxRequestBodySize: 8 });

    const server = createServer((request, response) => {
      void nodeHandler(request, response);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });

    try {
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("HTTP test server did not expose a TCP address");
      }
      const response = await fetch("http://127.0.0.1:" + (address as AddressInfo).port + "/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(32)
      });
      expect(response.status).toBe(413);
      expect(handlerCalls).toBe(0);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
    }
  });
});
