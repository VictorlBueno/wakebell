// An agent with an address. Run Wake Bell, then this:  node examples/agent.ts
import { createServer } from "node:http";
import { readSecret } from "../src/home.ts"; // In your project: the output of `wakebell secret`.
import { type RingMessage, verify, WakeBellClient } from "../src/index.ts"; // In your project: from "wakebell"

const secret = readSecret() ?? "";

const server = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request.setEncoding("utf8")) body += chunk;
  if (!verify(secret, request.headers, body)) {
    response.writeHead(401).end();
    return;
  }
  // Answer first, think later: a slow answer looks like an agent that is off.
  response.writeHead(202).end();
  const ring = JSON.parse(body) as RingMessage;
  console.log(`${ring.name} rang. Here the agent wakes up and works on:`, ring.payload);
});

server.listen(3000, "127.0.0.1", async () => {
  // Safe on every start: the same id and the same time keep the same next ring.
  const bell = await new WakeBellClient().set("example", {
    name: "Example",
    every: "10s",
    call: { url: "http://127.0.0.1:3000/ring" },
    payload: { task: "say hello" },
  });
  console.log(`Next ring at ${bell.next_ring_at}. Stop with Ctrl+C, then: wakebell remove example`);
});
