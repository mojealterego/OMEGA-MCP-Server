import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createOmegaMcpServer } from "./server.js";

const server = createOmegaMcpServer("stdio");
const transport = new StdioServerTransport();
await server.connect(transport);
