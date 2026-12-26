// Wake Bell inside your own program, with no server:  node examples/in_process.ts
import { WakeBell } from "../src/index.ts"; // In your project: from "wakebell"

const finished = Promise.withResolvers<void>();
const bells = new WakeBell({
  file: ":memory:", // A real agent wants a real file, such as "./bells.db".
  handlers: {
    async agent(ring) {
      console.log(`Ring ${ring.reminder + 1}:`, ring.payload);
      // The first time ask for a moment more, then say it is done.
      if (ring.reminder === 0) return { snooze: "2s" };
      finished.resolve();
      return { done: true };
    },
  },
}).start();

bells.add({
  in: "1s",
  call: { handler: "agent" },
  payload: "drink water",
  until_done: { every: "10m", times: 3 },
});

await finished.promise;
await bells.close();
