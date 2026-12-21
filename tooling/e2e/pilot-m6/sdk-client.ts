import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

export async function connectMcpClient(mcpUrl: string, accessToken: string) {
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: {
        authorization: `Bearer ${accessToken}`,
      },
    },
  });
  const client = new Client({
    name: "almetia-b20-e2e-client",
    version: "1.0.0",
  });
  const adapter: Transport = {
    start: () => transport.start(),
    send: (message, options) => transport.send(message, options),
    close: () => transport.close(),
    setProtocolVersion: (version) => transport.setProtocolVersion(version),
  };
  Object.defineProperties(adapter, {
    onclose: {
      enumerable: true,
      get: () => transport.onclose,
      set: (fn: StreamableHTTPClientTransport["onclose"]) => {
        if (fn === undefined) {
          delete transport.onclose;
        } else {
          transport.onclose = fn;
        }
      },
    },
    onerror: {
      enumerable: true,
      get: () => transport.onerror,
      set: (fn: StreamableHTTPClientTransport["onerror"]) => {
        if (fn === undefined) {
          delete transport.onerror;
        } else {
          transport.onerror = fn;
        }
      },
    },
    onmessage: {
      enumerable: true,
      get: () => transport.onmessage,
      set: (fn: StreamableHTTPClientTransport["onmessage"]) => {
        if (fn === undefined) {
          delete transport.onmessage;
        } else {
          transport.onmessage = fn;
        }
      },
    },
  });
  await client.connect(adapter);
  return {
    client,
    close: async () => {
      await client.close();
      await transport.close();
    },
  };
}
